/** Blender 模式下的临时白模工作区，只有用户明确导入才打开工程。 */
import { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { parseProjectModelRef } from '../../services/projectSettingsService';
import { DirectorOperationError } from '../../services/director/directorNodeOperationService';
import {
  checkSculta, generateScultaPreview, SCULTA_DESCRIPTION_LIMIT, ScultaError,
  type ScultaInstallation, type ScultaPreview,
} from '../../services/director/directorScultaService';
import { openExternal } from '../settings/providerConnection/providerConnectionShared';
import ModelSelector from '../nodes/shared/ModelSelector';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';

const RELEASE = 'https://github.com/wrong-nebula/sculta/releases/tag/v0.4.7';
const EXAMPLE = '搭一间 6 米宽的客厅，后墙开一扇门，中央放一张圆桌和四把椅子。';

export default function DirectorScultaDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const t = useT();
  const projectId = useAppStore((state) => state.currentProjectId);
  const data = useAppStore((state) => state.nodes.find((node) => node.id === nodeId && node.type === 'ai-director')?.data);
  const defaultText = useAppStore((state) => state.projects.find((project) => project.id === projectId)?.settings?.defaultModels?.text);
  const initialModel = parseProjectModelRef(defaultText);
  const [model, setModel] = useState(initialModel?.workflowId ? '' : initialModel?.model ?? '');
  const [provider, setProvider] = useState(initialModel?.workflowId ? '' : initialModel?.provider ?? '');
  const [description, setDescription] = useState('');
  const [installation, setInstallation] = useState<ScultaInstallation | null>(null);
  const [preview, setPreview] = useState<ScultaPreview | null>(null);
  const [busy, setBusy] = useState<'check' | 'generate' | 'import' | null>('check');
  const [error, setError] = useState('');
  const original = useRef({ projectId, instanceId: data?.directorInstanceId });
  const operation = useRef<AbortController | null>(null);
  const activePreview = useRef<ScultaPreview | null>(null);

  function invalidatePreview() {
    activePreview.current?.discard();
    activePreview.current = null;
    setPreview(null);
    setError('');
  }

  function close() {
    operation.current?.abort();
    onClose();
  }

  async function check() {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError('');
    setBusy('check');
    try {
      const result = await checkSculta();
      if (!controller.signal.aborted) setInstallation(result);
    } catch {
      if (!controller.signal.aborted) setError('检测 Sculta 失败，请更新并重启桌面版后重试');
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(null);
      }
    }
  }

  useEffect(() => {
    let disposed = false;
    queueMicrotask(() => { if (!disposed) void check(); });
    return () => {
      disposed = true;
      operation.current?.abort();
      operation.current = null;
      activePreview.current?.discard();
    };
  }, []);
  useEffect(() => {
    if (projectId !== original.current.projectId || !data || data.directorRuntimeKind !== 'blender'
      || data.directorInstanceId !== original.current.instanceId) {
      operation.current?.abort();
      onClose();
    }
  }, [data, projectId, onClose]);

  const ready = installation?.status === 'ready';
  const needsInstall = installation?.status === 'missing' || installation?.status === 'incompatible';
  const canGenerate = ready && !busy && !!model && !!provider && !!description.trim();

  async function run(action: 'generate' | 'import') {
    if (operation.current || (action === 'generate' ? !canGenerate : !preview)) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(action);
    setError('');
    try {
      if (action === 'generate') {
        const next = await generateScultaPreview({ nodeId, description, provider, model, signal: controller.signal });
        if (controller.signal.aborted) { next.discard(); return; }
        activePreview.current?.discard();
        activePreview.current = next;
        setPreview(next);
      } else if (preview) {
        await preview.openInBlender(controller.signal);
        activePreview.current = null;
        if (!controller.signal.aborted) {
          operation.current = null;
          onClose();
        }
      }
    } catch (cause) {
      if (action === 'import') {
        activePreview.current?.discard();
        activePreview.current = null;
        if (operation.current === controller) setPreview(null);
      }
      if (!controller.signal.aborted && !(cause instanceof Error && cause.name === 'AbortError')) {
        setError(cause instanceof ScultaError || cause instanceof DirectorOperationError
          ? cause.message : '操作失败，请重新生成白模后再试');
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(null);
      }
    }
  }

  return (
    <ModalOverlay isOpen onClose={close} ariaLabel={t('AI 搭景')} motionPreset="quick" closeOnBackdrop={false}
      className="ui-dialog-surface max-h-[calc(100dvh-32px)] w-[min(920px,calc(100vw-32px))] border-canvas-border text-canvas-text">
      <header className="flex shrink-0 items-center gap-2 border-b border-canvas-border p-3">
        <Icon icon="lucide:shapes" width={17} />
        <h2 className="flex-1 text-sm font-semibold">{t('AI 搭景')}</h2>
        {ready && <span className="ui-badge ui-badge--success"><span className="ui-badge__dot" />Sculta 0.4.7</span>}
        <PopupCloseButton ariaLabel={t('关闭搭景')} onClick={close} />
      </header>
      <div className="ui-scroll grid min-h-0 grid-cols-1 overflow-y-auto md:grid-cols-[minmax(0,1fr)_340px]">
        <section className="flex min-h-60 min-w-0 flex-col gap-2 p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="ui-subtitle">{t('白模预览')}</h3>
            {preview && <span className="ui-hint">{t('{count} 个独立物件', { count: preview.partCount })}</span>}
          </div>
          <div className="relative grid min-h-52 flex-1 place-items-center overflow-hidden rounded-lg border border-canvas-border bg-canvas-card md:min-h-96">
            {preview ? (
              <img alt={t('白模预览')} className="absolute inset-0 h-full w-full object-contain" src={preview.imageUrl} draggable={false} />
            ) : (
              <div className="flex max-w-64 flex-col items-center gap-3 p-3 text-center text-canvas-text-secondary">
                <Icon icon="lucide:box" width={38} />
                <p className="ui-hint">{t('描述房间布局、尺寸和道具，生成白模后在这里检查构图。')}</p>
              </div>
            )}
            {busy && <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 bg-canvas-surface/90 p-3 text-sm">
              <span className="ui-spinner" />
              {t(busy === 'check' ? '检测中…' : busy === 'generate' ? '正在生成白模…' : '正在打开 Blender…')}
            </div>}
          </div>
        </section>
        <aside className="flex min-w-0 flex-col gap-3 border-t border-canvas-border p-3 md:border-l md:border-t-0">
          {installation?.status === 'unsupported' && <p className="ui-alert ui-alert--info text-xs">{t('AI 搭景需要 Windows x64 或 macOS 桌面版')}</p>}
          {needsInstall && (
            <section className="flex flex-col gap-2 rounded-lg border border-canvas-border bg-canvas-card p-2">
              <h3 className="ui-subtitle">{t(installation.status === 'missing'
                ? '未找到 Sculta，请安装后重新检测' : 'Sculta 版本或文件校验不匹配，请使用官方 0.4.7 版本')}</h3>
              <p className="ui-hint">{t('下载与系统匹配的官方压缩包，解压后将命令行程序放在以下位置。')}</p>
              <code className="select-text break-all text-xs">{installation.platform === 'windows-x64'
                ? '%LOCALAPPDATA%\\sculta\\bin\\sculta.exe' : '~/.local/bin/sculta'}</code>
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => void openExternal(RELEASE)}>
                {t('打开 Sculta 下载页')}<Icon icon="lucide:external-link" width={13} />
              </button>
            </section>
          )}
          {(!busy && installation?.status !== 'unsupported' && (!ready || error)) && (
            <button type="button" className="ui-btn ui-btn--sm" onClick={() => void check()}>{t('重新检测')}</button>
          )}
          <fieldset className="ui-field" disabled={!!busy} inert={!!busy}>
            <label className="ui-label">{t('文本模型')}</label>
            <ModelSelector nodeType="ai-text" selectedProvider={provider} selectedModel={model} persistPreference={false}
              onSelect={(option) => {
                if (option.provider !== provider || option.value !== model) invalidatePreview();
                setProvider(option.provider); setModel(option.value);
              }} />
          </fieldset>
          <div className="ui-field">
            <div className="flex items-center justify-between gap-2">
              <label className="ui-label" htmlFor={`sculta-${nodeId}`}>{t('布景描述')}</label>
              <button className="ui-btn ui-btn--link ui-btn--sm" type="button" disabled={!!busy}
                onClick={() => { invalidatePreview(); setDescription(t(EXAMPLE)); }}>{t('填入搭景示例')}</button>
            </div>
            <textarea id={`sculta-${nodeId}`} className="ui-textarea min-h-28 resize-y" rows={5} value={description}
              placeholder={t(EXAMPLE)} disabled={!!busy} maxLength={SCULTA_DESCRIPTION_LIMIT}
              onChange={(event) => { invalidatePreview(); setDescription(event.target.value); }} />
            <span className="ui-hint">{t('只发送文字描述。更改描述后，请重新生成白模。')}</span>
          </div>
          {error && <p className="ui-error" role="alert">{t(error)}</p>}
          <div className="mt-auto flex flex-col gap-2">
            {busy === 'generate' || busy === 'import' ? (
              <button type="button" className="ui-btn ui-btn--block" onClick={() => operation.current?.abort()}>{t('取消')}</button>
            ) : (
              <button type="button" disabled={!canGenerate} className={`ui-btn ui-btn--block ${preview ? 'ui-btn--secondary' : 'ui-btn--primary'}`}
                onClick={() => void run('generate')}>{t(preview ? '重新生成白模' : '生成白模')}</button>
            )}
            {preview && <>
              <button type="button" className="ui-btn ui-btn--primary ui-btn--block" disabled={!!busy}
                onClick={() => void run('import')}>{t('将预览导入 Blender')}</button>
              <p className="ui-hint">{t('预览保留 30 分钟。导入后，在 Blender 点「保存并返回 AI Canvas」以同步工程和截图。')}</p>
            </>}
          </div>
        </aside>
      </div>
    </ModalOverlay>
  );
}
