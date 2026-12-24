import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store/useAppStore';
import type { OfflinePage, WebPreview } from '../../types/webPreview';
import {
  canvasMediaImportsPaused, completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation,
  trackCanvasMediaImport,
} from '../canvasDerivationGuard';
import { isTauriEnv } from '../fileService';
import { readVerifiedProjectFile, sha256Hex, writeImmutableProjectFile } from '../fs/projectFiles';
import { buildWebBundle, type PageFolder } from './bundle';
import { offlinePath, PAGE_LIMITS, publicPage, webSource } from './policy';

const stale = () => new Error('画布已更改，请重试');

function webNode(id: string) {
  const state = useAppStore.getState();
  const node = state.nodes.find((item) => item.id === id && item.type === 'web-preview');
  if (!node || !state.currentProjectId || canvasMediaImportsPaused()) throw stale();
  return { state, source: node.data.webPreview };
}

export function saveWebsite(id: string, address: string) {
  const url = publicPage(address);
  if (!url) throw new Error('请输入不含凭据的公开 HTTPS 网址');
  const page: WebPreview = { kind: 'website', url };
  webNode(id).state.updateNodeData(id, { webPreview: page });
}

export async function savePageFolder(id: string, folder: PageFolder, signal: AbortSignal) {
  if (!isTauriEnv()) throw new Error('请在桌面版打开离线网页');
  const { state, source } = webNode(id);
  const guard = registerCanvasDerivation(state, id);
  if (!guard) throw stale();
  const assertCurrent = () => {
    signal.throwIfAborted();
    const live = webNode(id);
    if (!isCanvasDerivationFresh(guard, live.state) || live.source !== source) throw stale();
  };
  try {
    await trackCanvasMediaImport(guard.projectId, (async () => {
      const data = await buildWebBundle(folder, signal);
      const sha256 = await sha256Hex(data);
      const page: OfflinePage = {
        kind: 'offline', title: folder.title, count: folder.entries.length,
        file: { sha256, bytes: data.byteLength, relativePath: offlinePath(sha256) },
      };
      if (!webSource(page)) throw new Error('网页目录包含无效路径');
      assertCurrent();
      await writeImmutableProjectFile({
        projectId: guard.projectId, reference: page.file, data, maxBytes: PAGE_LIMITS.bytes, assertCurrent,
      });
      assertCurrent();
      useAppStore.getState().updateNodeData(id, { webPreview: page });
    })(), id);
  } finally {
    completeCanvasDerivation(guard);
  }
}

export interface PageSession { src: string; close: () => void }

/** A manual start owns its lease until replacement, component unmount or explicit stop. */
export async function openPageSession(projectId: string, page: WebPreview, signal: AbortSignal): Promise<PageSession> {
  signal.throwIfAborted();
  const source = webSource(page);
  if (!source) throw new Error('网页来源无效，请重新选择');
  // Tauri cannot distinguish a subframe from the host for IPC on Linux and Android.
  if (isTauriEnv() && !/^(win|mac)/i.test(navigator.platform)) {
    throw new Error('此平台无法隔离网页权限，请使用系统浏览器');
  }
  if (source.kind === 'website') return { src: source.url, close: () => {} };
  if (!isTauriEnv()) throw new Error('请在桌面版打开离线网页');
  let id: string;
  try {
    const bytes = await readVerifiedProjectFile({ projectId, reference: source.file, maxBytes: PAGE_LIMITS.bytes });
    signal.throwIfAborted();
    id = await invoke<string>('web_preview_session', bytes);
  } catch (cause) {
    signal.throwIfAborted();
    throw new Error(cause === '请先关闭其他离线网页' ? cause : '无法打开网页资源包，请重新选择目录', { cause });
  }
  let released = false;
  const close = () => {
    if (released) return;
    released = true;
    signal.removeEventListener('abort', close);
    void invoke('web_preview_session', { close: id }).catch(() => undefined);
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    return { src: convertFileSrc(id, 'canvas-preview') + '/index.html', close };
  } catch (error) {
    close();
    throw error;
  }
}

export async function openSiteExternally(address: string) {
  const url = publicPage(address);
  if (!url) return;
  if (isTauriEnv()) await import('@tauri-apps/plugin-shell').then(({ open }) => open(url));
  else window.open(url, '_blank', 'noopener,noreferrer');
}
