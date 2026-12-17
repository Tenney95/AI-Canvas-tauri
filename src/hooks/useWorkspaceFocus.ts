import { useLayoutEffect, useRef } from 'react';
import { useAppStore } from '../store/useAppStore';

/** 两页常驻以保留草稿，先移出离开页的焦点，待画布解除 inert 后再交接。 */
export function useWorkspaceFocus(canvasVisible: boolean, currentProjectId: string | null) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const workbenchRef = useRef<HTMLDivElement>(null);
  const pendingCanvas = useRef<string | null>(null);

  // 隐藏属性在 React 提交时写入，等到布局 effect 再 blur 已经太晚。
  useLayoutEffect(() => useAppStore.subscribe((next, previous) => {
    if (next.projectWorkspaceView === previous.projectWorkspaceView) return;
    pendingCanvas.current = null;
    const returning = next.projectWorkspaceView === 'canvas';
    const outgoing = returning ? workbenchRef.current : canvasRef.current;
    const active = outgoing?.ownerDocument.activeElement;
    if (!active || !outgoing?.contains(active) || !('blur' in active) || typeof active.blur !== 'function') return;
    if (returning && next.currentProjectId === previous.currentProjectId && next.projectLoadStatus === 'ready') {
      pendingCanvas.current = next.currentProjectId;
    }
    active.blur();
  }), []);

  useLayoutEffect(() => {
    const projectId = pendingCanvas.current;
    pendingCanvas.current = null;
    const canvas = canvasRef.current;
    if (!canvasVisible || !projectId || projectId !== currentProjectId || !canvas || canvas.inert) return;
    const doc = canvas.ownerDocument;
    if (doc.activeElement !== doc.body || doc.querySelector('[aria-modal="true"], dialog[open]')) return;
    canvas.focus({ preventScroll: true });
  }, [canvasVisible, currentProjectId]);

  return { canvasRef, workbenchRef };
}
