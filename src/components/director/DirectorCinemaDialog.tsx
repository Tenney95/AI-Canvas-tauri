import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'framer-motion';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { CINEMA_FPS } from '../../services/director/cinema/schema';
import { resolveAppearanceMode } from '../../services/appearance/appearanceRuntime';
import { useAppStore } from '../../store/useAppStore';
import { addNativeEditCommandListener, resolveUndoRedoShortcut } from '../../utils/editHistoryShortcut';
import { isEditableTarget } from '../../utils/textSelection';
import LazyLoadBoundary from '../shared/LazyLoadBoundary';
import type { CinemaScene } from '../../types/directorCinema';
import ModalOverlay from '../shared/ModalOverlay';
import ModelSelector from '../nodes/shared/ModelSelector';
import MentionEditor, { type MentionEditorHandle } from '../nodes/shared/MentionEditor';
import ConnectedNodesPreview from '../nodes/shared/ConnectedNodesPreview';
import Select from '../shared/Select';
import PopupCloseButton from '../shared/PopupCloseButton';
import { useCinemaEditor, type CinemaDialogProps, type CinemaEditor } from './useCinemaEditor';
import DirectorCinemaViewport from './DirectorCinemaViewport';
import './directorCinema.css';

const CinemaLibraryPanel = lazy(() => import('./CinemaLibraryPanel'));
const MetalFx = lazy(() => import('../nodes/shared/PolishMetalFx'));

function CinemaModelSelector({ editor, pill = false }: { editor: CinemaEditor; pill?: boolean }) {
  return <ModelSelector nodeType="ai-text" size="sm" appearance={pill ? 'pill' : 'default'}
    selectedModel={editor.model} selectedProvider={editor.provider}
    disabled={editor.locked || !!editor.preview || !editor.desktop} persistPreference={false}
    onSelect={(option) => editor.setSelection({ model: option.value, provider: option.provider })} />;
}

function LocalInstruction({ editor }: { editor: CinemaEditor }) {
  const t = useT();
  const reduceMotion = useReducedMotion();
  const performanceMode = useAppStore((s) => s.config.performanceMode);
  const theme = useAppStore((s) => resolveAppearanceMode(s.config.appearance?.mode ?? s.config.theme));
  const { target, locked, canRedesign } = editor;
  if (!target) return null;
  const submit = <button type="button" className="ui-ai-input__icon-btn ui-ai-input__submit"
    aria-label={t('生成改型')} title={!editor.model ? t('请先选择文本模型') : t('回车生成，Shift+Enter 换行')}
    disabled={!canRedesign} onClick={() => editor.generate(true)}>
    {editor.busy ? <span className="ui-spinner" /> : <Icon icon="lucide:arrow-up" width={16} />}
  </button>;
  return (
    <div className="cinema-note ui-ai-input" role="group" aria-label={t('修改选中造型')}
      data-part={target.partId ?? ''} data-actor={target.actorId} aria-busy={!!editor.busy}>
      <div className="ui-ai-input__body">
        <textarea className="ui-ai-input__editor" aria-label={t('造型修改指令')} rows={3} value={editor.instruction}
          maxLength={2000} autoFocus placeholder={t('描述想改变的外形、结构或材质…')} disabled={locked}
          onChange={(event) => editor.setInstruction(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.repeat) return;
            if (!canRedesign) return;
            event.preventDefault();
            editor.generate(true);
          }} />
        <PopupCloseButton ariaLabel={t('取消选中')} onClick={editor.resetSelection} disabled={locked} />
      </div>
      <div className="ui-ai-input__footer ui-ai-input__footer--single-row">
        <CinemaModelSelector editor={editor} pill />
        <div className="ui-ai-input__tools">
          <span className="cinema-lock" title={t('运镜与轨迹已锁定')}>
            <Icon icon="lucide:lock-keyhole" width={14} /><span className="sr-only">{t('运镜与轨迹已锁定')}</span>
          </span>
          <button type="button" disabled={locked} className="ui-ai-input__icon-btn cinema-local"
            title={t('试用本地改型')} aria-label={t('试用本地改型')} onClick={editor.tryExample}>
            <Icon icon="lucide:shapes" width={16} /><span>{t('试用本地改型')}</span>
          </button>
          {performanceMode || reduceMotion ? submit : (
            <LazyLoadBoundary label={t('助手发送按钮特效')} errorFallback={submit}>
              <Suspense fallback={submit}>
                <MetalFx className="ui-ai-input__send-metal" variant="circle" theme={theme}
                  preset={theme === 'light' ? 'silver' : 'chromatic'} strength={theme === 'light' ? 0.65 : 0.81}
                  paused={!canRedesign} normalizeHostStyles={false} innerShadow>{submit}</MetalFx>
              </Suspense>
            </LazyLoadBoundary>
          )}
        </div>
      </div>
    </div>
  );
}

function Objects({ editor, scene }: { editor: CinemaEditor; scene: CinemaScene }) {
  const t = useT();
  const { target, ready, locked, preview } = editor;
  const disabled = !ready || locked || !!preview;
  return (
    <div className="cinema-objects">
      <div className="cinema-row">
        <h3>{t('场景对象')}</h3>
        <span className="cinema-spacer" />
        <span className="ui-hint">{t('{count} 个对象', { count: scene.actors.length })}</span>
      </div>
      <div className="cinema-tree">
        {scene.actors.map((actor) => (
          <div key={actor.id}>
            <button type="button" data-actor={actor.id} className="cinema-object" disabled={disabled}
              aria-pressed={target?.actorId === actor.id && !target.partId}
              onClick={() => editor.select({ actorId: actor.id }, true)}>
              <Icon icon="lucide:box" width={17} />
              <span className="truncate">{t(actor.name)}</span>
              <span className="cinema-spacer" />
              {actor.model && <Icon icon="lucide:pin" width={13} />}
              <small>{actor.model?.kind === 'glb' ? 'GLB' : t('整体')}</small>
            </button>
            {actor.model?.kind !== 'glb' && actor.parts.map((part) => (
              <button key={part.id} type="button" data-actor={actor.id} data-part={part.id} disabled={disabled}
                className="cinema-object is-part" aria-pressed={target?.actorId === actor.id && target.partId === part.id}
                onClick={() => editor.select({ actorId: actor.id, partId: part.id }, true)}>
                <Icon icon={part.id === 'wings' ? 'lucide:plane' : part.id === 'engines' ? 'lucide:fan' : 'lucide:component'} width={15} />
                <span className="truncate">{t(part.name)}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="cinema-locked">
        {[['lucide:video', '摄影机与运镜'], ['lucide:route', '运动轨迹'], ['lucide:mountain', '环境与灯光']].map(([icon, name]) =>
          <div className="cinema-row" key={name}><Icon icon={icon} width={15} />{t(name)}
            <span className="cinema-spacer" /><Icon icon="lucide:lock-keyhole" width={12} /></div>)}
      </div>
    </div>
  );
}

function CinemaPrompt({ editor }: { editor: CinemaEditor }) {
  const t = useT();
  const field = useRef<MentionEditorHandle>(null);
  const locked = editor.locked || !!editor.preview;
  return (
    <section className="cinema-prompt">
      <div className="cinema-row">
        <h3 id="cinema-prompt-label">{t('镜头描述')}</h3>
        <span className="cinema-spacer" /><span className="ui-hint">{t('5–15 秒')}</span>
      </div>
      <fieldset disabled={locked} inert={locked} className="grid min-w-0 gap-2">
        <ConnectedNodesPreview nodeId={editor.nodeId} onInsertMention={(mention) => {
          const match = /^@\{([^:}]+):([^}]*)\}$/.exec(mention);
          if (match) field.current?.insertMentionAtCursor(match[1], match[2]);
        }} />
        <div role="group" aria-labelledby="cinema-prompt-label" className="ui-textarea cinema-text">
          <MentionEditor ref={field} nodeId={editor.nodeId} value={editor.description} onChange={editor.setDescription}
            onSubmit={() => editor.generate(false)} canSubmit={editor.canGenerate} submitOnShiftEnter
            placeholder={t('描述主体、场景和运镜…')} />
        </div>
        <div className="cinema-row">
          <span className="ui-hint">{t('@ 引用连线素材')}</span>
          <span className="cinema-spacer" />
          {editor.description.length > 12000 && <span className="ui-error">{t('最多 12000 字符')}</span>}
        </div>
      </fieldset>
      <CinemaModelSelector editor={editor} />
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={!editor.canGenerate}
        title={!editor.model ? t('请先选择文本模型') : t('Shift+Enter 生成镜头')} onClick={() => editor.generate(false)}>
        <Icon icon="lucide:clapperboard" width={15} />{t('生成镜头')}
      </button>
    </section>
  );
}

function Examples({ editor }: { editor: CinemaEditor }) {
  const t = useT();
  return (
    <div className="cinema-examples">
      <h3>{t('本地示例')}</h3>
      <div className="cinema-row">
        {(['tide', 'rail'] as const).map((kind) => (
          <button type="button" key={kind} className="ui-btn ui-btn--secondary ui-btn--sm" data-example={kind}
            disabled={!editor.canCreateShot} onClick={() => editor.openExample(kind)}>
            <Icon icon={kind === 'tide' ? 'lucide:waves' : 'lucide:train-front'} width={15} />
            {kind === 'tide' ? t('潮汐之门') : t('雪原列车')}
          </button>
        ))}
      </div>
    </div>
  );
}

function Compare({ editor }: { editor: CinemaEditor }) {
  const t = useT();
  const { preview, ready, locked } = editor;
  if (!preview) return null;
  return (
    <div className="cinema-compare">
      {editor.current && <div className="ui-segmented ui-segmented--sm" role="group" aria-label={t('版本对比')}>
        {[true, false].map((original) => <button key={String(original)} type="button"
          className={`ui-segmented__item${preview.original === original ? ' is-active' : ''}`}
          disabled={locked} aria-pressed={preview.original === original} onClick={() => editor.compare(original)}>
          {original ? t('原版') : t('候选')}
        </button>)}
      </div>}
      <span className="cinema-spacer" />
      <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={locked} onClick={editor.discard}>{t('放弃')}</button>
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={!ready || locked || preview.original}
        onClick={() => editor.apply('adopt')}><Icon icon="lucide:check" width={15} />{t('采用')}</button>
    </div>
  );
}

function Backend({ editor }: { editor: CinemaEditor }) {
  const t = useT();
  const backend = editor.display?.backend;
  const status = editor.trial ? t('Cycles 精渲 · 第 {n} 帧', { n: editor.frame + 1 })
    : !editor.ready ? t('正在准备预览')
    : editor.scene?.actors.some((a) => a.model?.kind === 'glb') ? t('项目模型 · Three.js 渲染')
    : backend === 'sculta' ? t('Sculta 建模 · Three.js 渲染')
    : backend === 'three' ? t('Three.js 本地建模')
      : backend === 'missing' ? t('未安装 Sculta，已使用 Three.js 建模')
        : backend === 'incompatible' ? t('Sculta 版本不匹配，已使用 Three.js 建模')
          : t('Sculta 不可用，已使用 Three.js 建模');
  return <span className="cinema-backend" data-backend={backend}><Icon icon="lucide:layers-3" width={13} />{status}</span>;
}

export default function DirectorCinemaDialog(props: CinemaDialogProps) {
  const t = useT();
  const editor = useCinemaEditor(props);
  const [library, setLibrary] = useState(false);
  const count = useAppStore((s) => s.dramaAssets?.cinemaModels?.length ?? 0);
  const { scene, ready, busy, locked, playing, frame, play, seek, preview, canUndo, canRedo, apply, dirty, desktop } = editor;
  const output = ready && desktop && !dirty && !locked && !preview;

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (locked || event.defaultPrevented || event.isComposing || !(event.target instanceof HTMLElement)) return;
      const editCommand = resolveUndoRedoShortcut(event);
      if (editCommand) {
        if (isEditableTarget(event.target) || event.target.closest('select,[role=combobox],[role=menu]')) return;
        if (editCommand === 'redo' ? canRedo : canUndo) apply(editCommand);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const stepping = event.code === 'ArrowLeft' || event.code === 'ArrowRight';
      const playerButton = stepping && event.target.closest('.cinema-transport .ui-video-player__control');
      if (!playerButton && event.target.closest('button,input,textarea,select,[contenteditable=true],[role=combobox],[role=menu]')) return;
      if (event.code === 'Space' && !event.repeat) play();
      else if (event.code === 'ArrowLeft') seek(frame - 1);
      else if (event.code === 'ArrowRight') seek(frame + 1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }
    document.addEventListener('keydown', shortcut, true);
    const removeNativeEdit = addNativeEditCommandListener((command) => {
      if (locked) return false;
      const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      if (isEditableTarget(active) || active?.closest?.('select,[role=combobox],[role=menu]')) return false;
      if (command === 'redo' ? canRedo : canUndo) apply(command);
      return true;
    });
    return () => {
      document.removeEventListener('keydown', shortcut, true);
      removeNativeEdit();
    };
  }, [play, seek, frame, canUndo, canRedo, apply, locked]);

  return (
    <ModalOverlay isOpen ariaLabel={t('AI 电影动画')} closeOnBackdrop={false} motionPreset="quick"
      className="director-cinema border-canvas-border text-canvas-text" onClose={() => {
        if (busy) editor.cancel();
        else if (editor.trial) editor.dismissTrial();
        else if (preview) editor.discard();
        else if (library) setLibrary(false);
        else if (editor.target) editor.resetSelection();
        else props.onClose();
      }}>
      <header className="cinema-top cinema-row">
        <div className="cinema-symbol"><Icon icon="lucide:aperture" width={21} /></div>
        <span className="cinema-parent">{t('导演台')}</span><span className="cinema-parent">/</span>
        <h2>{t('AI 电影动画')}</h2>
        {scene && !editor.outdated ? <>
          <div className="cinema-row cinema-heading">
            <h3 className="truncate" title={t(scene.title)}>{t(scene.title)}</h3>
            <span className="cinema-specs">{scene.duration}s · {CINEMA_FPS} fps · {scene.aspectRatio}</span>
          </div>
          {preview ? <Compare editor={editor} /> : <>
            <span className="ui-hint cinema-save-state">{!desktop ? t('仅本次预览') : dirty ? t('示例 · 尚未保存') : t('已保存')}</span>
            <button className="ui-icon-btn" type="button" aria-label={t('撤销')} title={t('撤销')}
              disabled={!canUndo} onClick={() => apply('undo')}><Icon icon="lucide:undo-2" width={17} /></button>
            <button className="ui-icon-btn" type="button" aria-label={t('重做')} title={t('重做')}
              disabled={!canRedo} onClick={() => apply('redo')}><Icon icon="lucide:redo-2" width={17} /></button>
          </>}
        </> : <span className="cinema-spacer" />}
        {desktop && dirty && !preview && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
          aria-label={t('保存工程')} title={t('保存工程')} disabled={!ready || locked} onClick={() => apply('save')}>
          <Icon icon="lucide:save" /><span className="cinema-action-label">{t('保存工程')}</span></button>}
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={!output || !!editor.trial}
          aria-label={t('同步当前帧')} title={dirty ? t('请先保存电影工程') : editor.trial ? t('返回实时预览') : t('同步当前帧')}
          onClick={editor.outputFrame}>
          <Icon icon="lucide:scan-line" width={15} /><span className="cinema-action-label">{t('同步当前帧')}</span>
        </button>
        {desktop && scene && !preview && <>
          <Select className="cinema-engine" size="sm" aria-label={t('导出渲染器')} title={t('导出渲染器')}
            value={editor.cycles ? 'cycles' : 'three'} disabled={locked} onChange={(value) => editor.changeRenderer(value === 'cycles')}>
            <option value="three">Three.js</option>
            <option value="cycles">{t('Cycles 精渲')}</option>
          </Select>
          {editor.cycles && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
            aria-label={t('试渲当前帧')} title={t('试渲当前帧')} disabled={!ready || locked || !!editor.trial} onClick={editor.tryFrame}>
            <Icon icon="lucide:image" width={15} /><span className="cinema-action-label">{t('试渲当前帧')}</span>
          </button>}
        </>}
        <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={!output} aria-label={t('导出影片')}
          title={dirty ? t('请先保存电影工程') : t('1080p · 24 fps · 立体声')} onClick={editor.outputVideo}>
          <Icon icon="lucide:video" width={16} />{t('导出影片')}
        </button>
        <PopupCloseButton ariaLabel={t('关闭电影动画')} onClick={() => { editor.cancel(); props.onClose(); }} />
      </header>
      {!editor.outdated ? <div className="cinema-body">
        <div className="cinema-work">
          {scene ? <DirectorCinemaViewport editor={editor} scene={scene}>
            {!playing && !preview && !library && (editor.pinnedMesh
              ? <button type="button" className="cinema-note cinema-pin-note ui-btn ui-btn--secondary"
                  onClick={() => setLibrary(true)}><Icon icon="lucide:boxes" width={16} />{t('在三维资产库中换型')}</button>
              : <LocalInstruction editor={editor} />)}
          </DirectorCinemaViewport> : <div className="ui-empty">
            <Icon className="ui-empty__icon" icon="lucide:clapperboard" width={32} aria-hidden="true" />
            <p className="ui-empty__title">{t('还没有镜头')}</p>
            <p className="ui-empty__desc">{desktop
              ? t('输入描述并选择模型生成镜头，或打开本地示例。')
              : t('选择本地示例开始预览。')}</p>
          </div>}
          <aside className="cinema-side">
            {desktop && scene && <div role="group" aria-label={t('电影编辑工具')} className="cinema-side-tabs ui-segmented ui-segmented--sm">
              <button type="button" className={`ui-segmented__item${library ? '' : ' is-active'}`}
                aria-pressed={!library} disabled={locked} onClick={() => setLibrary(false)}>{t('镜头编辑')}</button>
              <button type="button" className={`ui-segmented__item${library ? ' is-active' : ''}`}
                aria-label={t('三维资产')} aria-pressed={library} disabled={locked} onClick={() => setLibrary(true)}>
                <Icon icon="lucide:boxes" width={15} />{t('三维资产')}{count > 0 && <small aria-hidden="true">{count}</small>}
              </button>
            </div>}
            {desktop && library && scene ? <Suspense fallback={<span className="ui-spinner" />}>
              <CinemaLibraryPanel key={editor.target?.actorId ?? scene.actors[0].id} editor={editor} scene={scene} />
            </Suspense> : <>
              <CinemaPrompt editor={editor} />
              {scene && <Objects editor={editor} scene={scene} />}
              <Examples editor={editor} />
            </>}
          </aside>
        </div>
        <footer className="cinema-row cinema-status">
          {scene && <Backend editor={editor} />}
          <span className="cinema-spacer" />
          {editor.error && <span className="cinema-alert" role="alert">{t(editor.error)}</span>}
          {!busy && editor.cycles && editor.needsBlender && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
            onClick={editor.chooseBlender}>{t('选择 Blender')}</button>}
          {busy ? <>{editor.cycles && editor.progress === null && <span className="ui-spinner" />}
            <span role="status">{editor.progress === 100 ? t('正在封装并保存影片') : t(busy)}</span>
            {editor.progress !== null && <>
              <progress className="cinema-progress" value={editor.progress} max={100} aria-label={t('导出进度')} />
              <span className="tabular-nums">{editor.progress}%</span>
            </>}
            <button type="button" className="ui-btn ui-btn--sm" onClick={editor.cancel}>{t('取消')}</button></>
            : !desktop && <span>{t('浏览器可试用编辑，保存与回填请使用桌面版')}</span>}
        </footer>
      </div> : <div className="cinema-loading" role={editor.error ? 'alert' : 'status'}>
        {editor.error ? t(editor.error) : t('正在读取电影工程')}
      </div>}
    </ModalOverlay>
  );
}
