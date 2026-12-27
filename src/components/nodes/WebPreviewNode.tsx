import { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import type { BaseNodeData } from '../../types';
import type { WebPreview } from '../../types/webPreview';
import { inspectPageFolder, type PageFolder } from '../../services/webPreview/bundle';
import { webSource } from '../../services/webPreview/policy';
import {
  openPageSession, openSiteExternally, savePageFolder, saveWebsite, type PageSession,
} from '../../services/webPreview/session';
import NodeLabel from './shared/NodeLabel';
import ResizeHandle from './shared/ResizeHandle';
import { useNodeRename } from './shared/useNodeRename';
import { bindWebPreviewScrollbars } from './webPreviewScrollbars';
import './webPreview.css';

type FrameProps = { id: string; projectId: string; value?: WebPreview };

function PageTool({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  return <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm web-tool" title={label}
    aria-label={label} onClick={onClick}><Icon icon={icon} width={16} /></button>;
}

function WebFrame({ id, projectId, value }: FrameProps) {
  const t = useT();
  const source = webSource(value);
  const [editing, setEditing] = useState(!source);
  const [address, setAddress] = useState(source?.kind === 'website' ? source.url : '');
  const [folder, setFolder] = useState<PageFolder>();
  const [session, setSession] = useState<PageSession>();
  const [interactive, setInteractive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(value && !source ? '网页来源无效，请重新选择' : '');
  const directory = useRef<HTMLInputElement>(null);
  const operation = useRef<AbortController | null>(null);
  const title = source?.kind === 'offline' ? source.title : source?.url;
  const external = source?.kind === 'website' && !editing;
  const size = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1) + ' MB';

  // A new source or project remounts this component. Never re-open from stored data.
  useEffect(() => () => operation.current?.abort(), []);

  function stop() {
    operation.current?.abort();
    operation.current = null;
    session?.close();
    setSession(undefined);
    setBusy(false);
    setInteractive(false);
    setError('');
  }

  function edit(next: boolean) {
    stop();
    setFolder(undefined);
    setAddress(source?.kind === 'website' ? source.url : '');
    setEditing(next);
  }

  function report(reason: unknown) {
    setError(reason instanceof Error ? reason.message : '网页预览失败，请重试');
  }

  async function submit() {
    if (busy) return;
    stop();
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    try {
      if (editing) {
        if (folder) await savePageFolder(id, folder, controller.signal);
        else saveWebsite(id, address);
        if (!controller.signal.aborted) edit(false);
      } else if (source) {
        const active = await openPageSession(projectId, source, controller.signal);
        if (controller.signal.aborted) { active.close(); return; }
        setSession(active);
        setInteractive(true);
      }
    } catch (reason) {
      if (!controller.signal.aborted) report(reason);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <>
    <div className="web-toolbar">
      <Icon className="web-source-icon" width={16} icon={source?.kind === 'offline' && !editing ? 'lucide:folder-open' : 'lucide:globe'} />
      <span className="web-location" title={editing ? undefined : title}>{editing ? t('网页来源') : title}</span>
      <fieldset className="web-tools nodrag nopan" disabled={busy}>
        {session && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
          aria-pressed={interactive} onClick={() => setInteractive(!interactive)}>
          <Icon icon={interactive ? 'lucide:hand' : 'lucide:mouse-pointer-2'} />
          {interactive ? t('退出交互') : t('进入交互')}
        </button>}
        {session && <PageTool icon="lucide:rotate-cw" label={t('刷新网页')} onClick={() => void submit()} />}
        {external && <PageTool icon="lucide:external-link" label={t('在浏览器打开')} onClick={() => {
          void openSiteExternally(source.url).catch(() => setError('无法打开浏览器'));
        }} />}
        {!editing && <PageTool icon="lucide:pencil" label={t('更换网页来源')} onClick={() => edit(true)} />}
        {session && <PageTool icon="lucide:x" label={t('关闭预览')} onClick={stop} />}
        {editing && source && <PageTool icon="lucide:x" label={t('取消更换')} onClick={() => edit(false)} />}
      </fieldset>
    </div>
    {session ? <div className={interactive ? 'web-frame nodrag nopan nowheel' : 'web-frame'}>
      <iframe ref={bindWebPreviewScrollbars} title={title} src={session.src} sandbox="allow-scripts" referrerPolicy="no-referrer"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
        inert={!interactive} tabIndex={interactive ? 0 : -1} />
    </div> : <div className="web-stage">
      <form className="web-picker nodrag nopan nowheel" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="web-emblem"><Icon icon={folder || (!editing && source?.kind === 'offline') ? 'lucide:folder-open' : 'lucide:panels-top-left'} width={24} /></div>
        <strong title={editing ? folder?.title : title}>{editing ? folder?.title || t('预览网页') : title}</strong>
        {editing && !folder && <>
          <div className="web-url">
            <input className="ui-input" type="text" inputMode="url" autoComplete="off" spellCheck={false}
              aria-label={t('公开 HTTPS 网址')} maxLength={2048} value={address} placeholder="https://example.com"
              disabled={busy} onChange={(event) => { setAddress(event.target.value); setError(''); }} />
            <button className="ui-btn ui-btn--primary ui-btn--sm" type="submit" disabled={!address.trim() || busy}>
              {t('保存网址')}<Icon icon="lucide:arrow-right" />
            </button>
          </div>
          <span className="web-divider">{t('或')}</span>
          <input type="file" ref={directory} hidden multiple {...{ webkitdirectory: '' }}
            aria-label={t('离线网页目录')} onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              if (!files.length) return;
              setError('');
              try { setFolder(inspectPageFolder(files)); } catch (reason) { report(reason); }
            }} />
          <button type="button" className="ui-btn ui-btn--secondary" onClick={() => directory.current?.click()} disabled={busy}>
            <Icon icon="lucide:folder-open" />{t('选择离线网页目录')}
          </button>
          <p>{t('选择包含 index.html 的静态目录，文件会随项目导出。')}</p>
        </>}
        {editing && folder && <>
          <details className="web-inventory">
            <summary>{t('收录 {count} 个文件，跳过 {skipped} 个', { count: folder.entries.length, skipped: folder.skipped })} · {size(folder.bytes)}</summary>
            <ul>{folder.entries.map(({ path }) => <li key={path}>{path}</li>)}</ul>
          </details>
          <p>{t('请核对资源清单，确认没有私密内容。')}</p>
          {!busy && <div className="web-actions">
            <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => edit(true)}>{t('返回')}</button>
            <button type="submit" className="ui-btn ui-btn--primary ui-btn--sm">{t('保存到项目')}</button>
          </div>}
        </>}
        {!editing && source && <>
          {source.kind === 'offline' && <span className="web-meta">{t('离线网页')} · {t('{count} 个文件', { count: source.count })} · {size(source.file.bytes)}</span>}
          <p>{t('仅预览可信内容。启动后，网页将在隔离框内运行。')}</p>
          {!busy && <button type="submit" className="ui-btn ui-btn--primary">
            <Icon icon="lucide:play" />{t('启动预览')}
          </button>}
        </>}
        {busy && <div className="web-actions">
          <span role="status">{editing ? t('正在保存网页…') : t('正在打开网页…')}</span>
          <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={stop}>{t('取消')}</button>
        </div>}
      </form>
    </div>}
    {error ? <div role="alert" className="web-status is-error">{t(error)}</div>
      : external && <div className="web-status">
        <Icon icon="lucide:info" />{t('若网站禁止嵌入，请在浏览器打开。')}
      </div>}
  </>;
}

export default function WebPreviewNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const projectId = useAppStore((s) => s.currentProjectId);
  const commit = useAppStore((s) => s.commitToHistory);
  const resize = useAppStore((s) => s.updateNodeDataTransient);
  const { displayLabel, handleRename } = useNodeRename(id, data, t('网页预览'));
  const width = Math.max(384, data.nodeWidth || 800);
  const height = Math.max(300, data.nodeHeight || 520);
  return <div className="node-wrapper relative web-wrapper" style={{ width }}>
    <NodeLabel kind="web-preview" label={displayLabel} displayId={data.displayId} nodeId={id} onRename={handleRename} />
    <div className={`node web-preview-node${selected ? ' selected' : ''}`} style={{ width, height }}>
      {projectId && <WebFrame key={JSON.stringify([projectId, id, data.webPreview])} id={id} projectId={projectId} value={data.webPreview} />}
    </div>
    <ResizeHandle nodeId={id} currentWidth={width} currentHeight={height} minWidth={384} minHeight={300}
      onResizeStart={commit} onResize={(nodeWidth, nodeHeight) => resize(id, { nodeWidth, nodeHeight })} />
  </div>;
}
