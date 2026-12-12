/**
 * useNodeCreation — 节点创建 Hook
 * 封装双击新建文本、文件拖放（浏览器 + Tauri 原生）
 */
import { t } from '../i18n';

import { useState, useRef, useCallback, useEffect } from 'react';
import { useReactFlow } from '@xyflow/react';
import type { Node as RFNode } from '@xyflow/react';
import { useAppStore, generateId, computeImageNodeDimensions } from '../store/useAppStore';
import { arrayBufferToBase64, copyFileToProjectData, readBinaryFile } from '../services/fileService';
import { nativeProjectImportOptions } from '../services/fs/projectFileStaging';
import { stageNativeTextSource } from '../services/nodeTextFilePersistence';
import type { BaseNodeData } from '../types';
import { isExternalDropCaptured } from '../utils/dropCapture';
import { nativeDropClientPosition } from '../utils/nativeDropPosition';
import { textNodeHeight } from '../utils/num';
import { COMFY_REFMOD_MIME } from '../utils/comfyRefmod';
import { registerCanvasImport, registerCanvasDerivation, isCanvasDerivationFresh, completeCanvasDerivation,
  canvasMediaImportsPaused, trackCanvasMediaImport } from '../services/canvasDerivationGuard';
import { getPreferredNodeModel } from '../services/modelPreferenceService';
import { createUiNodeData } from '../services/uiNodeCreationData';
import { DRAMA_ASSET_IMAGE_DRAG_TYPE, dropDramaAssetImage } from '../services/dramaAssetImageDrag';

import { classifyFile, MIME_MAP } from '../utils/sourceFileType';
export { classifyFile, FILE_EXT_IMAGE, FILE_EXT_VIDEO, FILE_EXT_AUDIO, FILE_EXT_TEXT } from '../utils/sourceFileType';
export type { FileCategory } from '../utils/sourceFileType';

type BrowserImageDropReason = 'busy' | 'no_image' | 'unsupported_source' | 'unsafe_destination' | 'redirect' | 'download' | 'invalid_image' | 'too_large' | 'local_import';

function browserImageDropMessage(reason?: BrowserImageDropReason): string {
  switch (reason) {
    case 'busy': return t('另一张网页图片正在导入，请稍后再拖一次');
    case 'no_image': return t('拖入的是网页链接或未识别到图片，请右键复制图片后粘贴');
    case 'unsupported_source': return t('此图片来自不支持的来源，请复制图片后粘贴或保存后拖入');
    case 'unsafe_destination': return t('图片地址无法安全访问，请复制图片后粘贴或保存后拖入');
    case 'redirect': return t('图片地址需要跳转，未继续下载；请复制图片后粘贴或保存后拖入');
    case 'download': return t('无法下载网页图片，请复制图片后粘贴或保存后拖入');
    case 'invalid_image': return t('拖入内容不是可读取的图片，请复制图片后粘贴或保存后拖入');
    case 'too_large': return t('网页图片超过拖入大小限制，请保存后作为本地文件导入');
    case 'local_import': return t('已读到网页图片，但未能写入画布，请复制图片后粘贴或保存后拖入');
    default: return t('网页图片无法导入，请复制图片后粘贴或保存后拖入');
  }
}

function getFileName(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}


// ── Hook ──

export function useNodeCreation() {
  const rf = useReactFlow();
  const addNode = useAppStore((s) => s.addNode);

  // ── Drag-over visual state (shared by browser HTML5 + Tauri native) ──
  const [isDragOver, setIsDragOver] = useState(false);
  const enterCount = useRef(0);
  const cancelForScriptPage = useCallback(() => {
    if (useAppStore.getState().projectWorkspaceView !== 'script') return false;
    enterCount.current = 0;
    setIsDragOver(false);
    return true;
  }, []);

  // ===========================
  //  Node creation helpers
  // ===========================

  const addTextNode = useCallback(
    (position: { x: number; y: number }, opts?: { label?: string; prompt?: string; width?: number; height?: number }) => {
      const defaultModel = getPreferredNodeModel('ai-text', useAppStore.getState());
      addNode({
        id: `node-${generateId()}`,
        type: 'ai-text',
        position,
        data: {
          ...createUiNodeData('ai-text', opts?.label ?? '生成文本'),
          prompt: opts?.prompt ?? '',
          nodeWidth: opts?.width ?? 280,
          nodeHeight: opts?.height ?? 160,
          ...defaultModel,
        },
      } as RFNode<BaseNodeData>);
    },
    [addNode],
  );

  // ===========================
  //  Browser HTML5 drag-and-drop
  // ===========================

  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (cancelForScriptPage()) return;
    if (Array.from(e.dataTransfer?.types ?? []).includes(COMFY_REFMOD_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    if (useAppStore.getState().workflowPanelOpen || isExternalDropCaptured()) return;
    enterCount.current++;
    if (e.dataTransfer?.types?.length > 0) setIsDragOver(true);
  }, [cancelForScriptPage]);

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (cancelForScriptPage()) return;
    if (Array.from(e.dataTransfer?.types ?? []).includes(COMFY_REFMOD_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  }, [cancelForScriptPage]);

  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (cancelForScriptPage()) return;
    if (Array.from(e.dataTransfer?.types ?? []).includes(COMFY_REFMOD_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    enterCount.current--;
    if (enterCount.current <= 0) {
      enterCount.current = 0;
      setIsDragOver(false);
    }
  }, [cancelForScriptPage]);

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      if (cancelForScriptPage()) return;
      const types = Array.from(e.dataTransfer?.types ?? []);
      if (types.includes(COMFY_REFMOD_MIME)) return;
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);
      enterCount.current = 0;
      if (useAppStore.getState().workflowPanelOpen || isExternalDropCaptured()) return;
      const dt = e.dataTransfer;
      if (!dt) return;
      const isDramaImage = types.includes(DRAMA_ASSET_IMAGE_DRAG_TYPE);
      if (!isDramaImage && dt.files.length === 0) return;
      const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      if (isDramaImage) {
        await dropDramaAssetImage(dt.getData(DRAMA_ASSET_IMAGE_DRAG_TYPE), pos);
        return;
      }
      await useAppStore.getState().pasteExternalFromDataTransfer(dt, pos, 20, '已拖入');
    },
    [rf, cancelForScriptPage],
  );

  // ===========================
  //  Tauri native drag-and-drop
  // ===========================

  const unlistenRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;

    let cancelled = false;

    (async () => {
      // Tauri v2 把拖拽拆成 drag-enter/over/drop/leave 四个事件。
      // 用【全局 listen】而非 webview 级 onDragDropEvent：后者收不到同进程 tauri-plugin-drag
      // （资源搜索窗拖拽）投递到本窗口的 drop。全局通道两种来源都能收到。
      const { listen, emit } = await import('@tauri-apps/api/event');

      // Clean up any previous listener before registering a new one
      unlistenRef.current?.();
      unlistenRef.current = null;
      if (cancelled) return;

      type DragPayload =
        | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
        | { type: 'over'; position: { x: number; y: number } }
        | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
        | { type: 'leave' };

      // drop 会同时从 webview 与全局两路到达（外部拖拽），去重
      let lastDropTs = 0;

      const handleDrag = async (payload: DragPayload) => {
        if (cancelled || cancelForScriptPage()) return;
        if (canvasMediaImportsPaused()) { setIsDragOver(false); return; }
        if (payload.type === 'drop') {
          if (Date.now() - lastDropTs < 400) return;
          lastDropTs = Date.now();
        }
        // 全屏编辑器（如合成器）独占外部拖放时，画布跳过建节点
        if (useAppStore.getState().workflowPanelOpen || isExternalDropCaptured()) { setIsDragOver(false); return; }

        if (payload.type === 'enter' || payload.type === 'over') {
          setIsDragOver(true);
          return;
        }
        if (payload.type === 'leave') {
          setIsDragOver(false);
          return;
        }

        // payload.type === 'drop'
        const { paths, position } = payload;
        setIsDragOver(false);
        if (!paths?.length) return;

        const flowPos = rf.screenToFlowPosition(nativeDropClientPosition(position));
        const store = useAppStore.getState();
        const canAdd = () => {
          const current = useAppStore.getState();
          return current.projectWorkspaceView !== 'script' && current.currentProjectId === store.currentProjectId;
        };
        const recordSuccessfulDrop = (path: string, nodeId: string, projectId: string) => {
          const current = useAppStore.getState();
          if (current.currentProjectId === projectId
            && current.nodes.some((node) => node.id === nodeId && node.data.status === 'success')) {
            void current.markAssetUsed({ path });
          }
        };
        let count = 0;
        const maxItems = 20;

        for (const fp of paths) {
          if (count >= maxItems) break;
          const ext = fp.split('.').pop()?.toLowerCase() || '';
          const fileName = getFileName(fp);
          const cat = classifyFile(ext);
          if (!cat) continue;

          const offX = count * 30;
          const offY = count * 30;

          if (canvasMediaImportsPaused() || !canAdd()) break;
          const importGuard = registerCanvasImport(useAppStore.getState());
          if (!importGuard) break;
          const isFresh = () => canAdd() && isCanvasDerivationFresh(importGuard, useAppStore.getState());
          const projectId = store.currentProjectId;
          const textStaging = cat === 'text' ? nativeProjectImportOptions(projectId)?.staging : undefined;
          try {
            if (cat !== 'text' && projectId && projectId !== 'default') {
              // 立即显示占位节点；后台复制只允许回写原项目、原节点与原 revision。
              const nodeId = `node-${generateId()}`;
              const type = `ai-${cat}` as BaseNodeData['type'];
              const field = cat === 'image' ? 'imageUrl' : cat === 'video' ? 'videoUrl' : 'audioUrl';
              store.addNode({
                id: nodeId, type,
                position: { x: flowPos.x + offX, y: flowPos.y + offY },
                data: { label: fileName, type, role: 'source', status: 'loading',
                  nodeWidth: cat === 'audio' ? 260 : 280, nodeHeight: cat === 'audio' ? 140 : cat === 'image' ? 158 : 160 },
              });
              count++;
              const guard = registerCanvasDerivation(useAppStore.getState(), nodeId);
              if (!guard) continue;
              const native = nativeProjectImportOptions(projectId);
              const pending = trackCanvasMediaImport(projectId, (async () => {
                const canWrite = () => isCanvasDerivationFresh(guard, useAppStore.getState());
                try {
                  const result = native
                    ? await copyFileToProjectData(fp, projectId, { ...native, redactErrors: true, throwOnError: true })
                    : await copyFileToProjectData(fp, projectId);
                  if (!canWrite()) return;
                  let url = result?.assetUrl;
                  if (!url) {
                    if (native) throw new Error('无法读取文件');
                    const content = await readBinaryFile(fp);
                    if (!canWrite()) return;
                    url = `data:${MIME_MAP[ext] || 'application/octet-stream'};base64,${arrayBufferToBase64(content.buffer)}`;
                  }
                  const dims = cat === 'image' ? await computeImageNodeDimensions(url) : {};
                  if (!canWrite()) return;
                  useAppStore.getState().updateNodeDataTransient(nodeId, {
                    [field]: url, status: 'success', ...dims,
                    ...(result?.assetUrl ? { label: result.fileName, filePath: result.filePath, fileName: result.fileName } : {}),
                  });
                  native?.staging.commit();
                  recordSuccessfulDrop(fp, nodeId, projectId);
                } catch (err) {
                  if (canWrite()) useAppStore.getState().updateNodeDataTransient(nodeId, {
                    status: 'error', error: err instanceof Error ? err.message : '拷贝失败',
                  });
                } finally {
                  completeCanvasDerivation(guard);
                  await native?.staging.discard();
                }
              })(), nodeId);
              // 第一项可能已落盘但仍在测量尺寸。同批后续项待节点发布后再查重。
              if (native) await pending;
              continue;
            }

            if (cat === 'text') {
              const isMarkdown = ext === 'md';
              const source = projectId && textStaging ? await stageNativeTextSource(projectId, fp, textStaging,
                () => { if (!isFresh()) throw new Error('原画布已变化'); }) : undefined;
              const text = source?.output ?? new TextDecoder().decode(await readBinaryFile(fp));
              if (!isFresh()) break;
              if (!isMarkdown && !text.trim()) continue;
              const lines = text.split('\n').length;
              const nodeType = isMarkdown ? 'ai-markdown' : 'ai-text';
              store.addNode({
                id: `node-${generateId()}`, type: nodeType,
                position: { x: flowPos.x + offX, y: flowPos.y + offY },
                data: { label: fileName, type: nodeType, role: 'source', output: text, status: 'success', fileName, ...source,
                  nodeWidth: 280, nodeHeight: isMarkdown ? textNodeHeight(lines, 160) : textNodeHeight(lines) },
              });
              textStaging?.commit();
            } else {
              const content = await readBinaryFile(fp);
              if (!isFresh()) break;
              const dataUrl = `data:${MIME_MAP[ext] || 'application/octet-stream'};base64,${arrayBufferToBase64(content.buffer)}`;
              const dims = cat === 'image' ? await computeImageNodeDimensions(dataUrl)
                : { nodeWidth: cat === 'audio' ? 260 : 280, nodeHeight: cat === 'audio' ? 140 : 160 };
              if (!isFresh()) break;
              const type = `ai-${cat}` as BaseNodeData['type'];
              store.addNode({
                id: `node-${generateId()}`, type,
                position: { x: flowPos.x + offX, y: flowPos.y + offY },
                data: { label: fileName, type, role: 'source', status: 'success', fileName, ...dims,
                  [cat === 'image' ? 'imageUrl' : cat === 'video' ? 'videoUrl' : 'audioUrl']: dataUrl },
              });
            }
            if (projectId) void useAppStore.getState().markAssetUsed({ path: fp });
            count++;
          } catch {
            if (isFresh()) store.showToast(t('文件读取失败'), 'error');
          } finally {
            completeCanvasDerivation(importGuard);
            if (textStaging) await textStaging.discard();
          }
        }

        if (count > 0 && canAdd()) store.showToast(t('已拖入 {count} 个源节点', { count }));
      };

      type RawPaths = { paths: string[]; position: { x: number; y: number } };
      // webview 级：外部拖拽的 enter/over/leave/drop 只发到目标 webview
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      const unWebview = await getCurrentWebview().onDragDropEvent((e) => {
        if (e.payload.type !== 'over') console.log('[drag webview]', e.payload.type);
        handleDrag(e.payload as DragPayload);
      });

      type BrowserImageOffer = { id: string; x: number; y: number };
      let queuedImage: {
        id: string;
        pos: { x: number; y: number };
        guard: NonNullable<ReturnType<typeof registerCanvasImport>>;
        timer: number;
      } | undefined;
      const resetImage = () => {
        if (!queuedImage) return;
        window.clearTimeout(queuedImage.timer);
        completeCanvasDerivation(queuedImage.guard);
        queuedImage = undefined;
      };
      const handleImageResult = async (event: Event) => {
        const payload = (event as CustomEvent<{ id: string; image: string | null; error?: BrowserImageDropReason }>).detail;
        if (!payload) return;
        const queued = queuedImage;
        if (!queued || payload.id !== queued.id) return;
        const current = useAppStore.getState();
        const fresh = !cancelled && !canvasMediaImportsPaused() && !isExternalDropCaptured() &&
          !current.workflowPanelOpen && current.projectWorkspaceView !== 'script' &&
          isCanvasDerivationFresh(queued.guard, current);
        resetImage();
        if (!fresh) return;
        const mime = payload.image?.match(/^data:image\/(png|jpeg|webp|gif);base64,/);
        if (!mime || !payload.image || payload.image.length > (16 << 20) + 64) {
          useAppStore.getState().showToast(browserImageDropMessage(payload.error), 'error');
          return;
        }
        try {
          const body = atob(payload.image.slice(mime[0].length));
          const bytes = Uint8Array.from(body, (value) => value.charCodeAt(0));
          const file = new File([bytes], 'web-image.' + (mime[1] === 'jpeg' ? 'jpg' : mime[1]), { type: 'image/' + mime[1] });
          const data = new DataTransfer();
          data.items.add(file);
          await useAppStore.getState().pasteExternalFromDataTransfer(data, queued.pos, 1, '已拖入');
        } catch {
          if (!cancelled) useAppStore.getState().showToast(browserImageDropMessage('local_import'), 'error');
        }
      };
      const handleImageOffer = (event: Event) => {
        const payload = (event as CustomEvent<BrowserImageOffer>).detail;
        if (!payload) return;
        if (cancelled || cancelForScriptPage() || canvasMediaImportsPaused() ||
            useAppStore.getState().workflowPanelOpen || isExternalDropCaptured()) return;
        if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y) || !/^[A-Za-z0-9_-]{22}$/.test(payload.id)) return;
        const point = nativeDropClientPosition({ x: payload.x, y: payload.y });
        const target = document.elementFromPoint(point.x, point.y);
        if (!target?.closest('.react-flow__pane') || target.closest('[role="dialog"],input,textarea,[contenteditable="true"]') || queuedImage) return;
        const guard = registerCanvasImport(useAppStore.getState());
        if (!guard) return;
        queuedImage = {
          id: payload.id, pos: rf.screenToFlowPosition(point), guard,
          timer: window.setTimeout(resetImage, 15_000),
        };
        void emit('canvas-browser-image-accept', payload.id).catch(resetImage);
      };
      window.addEventListener('canvas-browser-image-result', handleImageResult);
      window.addEventListener('canvas-browser-image-offer', handleImageOffer);
      const un = [
        unWebview, resetImage,
        () => window.removeEventListener('canvas-browser-image-result', handleImageResult),
        () => window.removeEventListener('canvas-browser-image-offer', handleImageOffer),
        // 全局 drop：补上 tauri-plugin-drag（资源搜索窗）投递、webview 收不到的 drop（外部 drop 也会来一份 → 去重）
        await listen<RawPaths>('tauri://drag-drop', (e) => {
          console.log('[drag global drop]', e.payload.paths);
          handleDrag({ type: 'drop', paths: e.payload.paths, position: e.payload.position });
        }),
      ];
      if (cancelled) un.forEach((u) => u());
      else unlistenRef.current = () => un.forEach((u) => u());
    })();

    return () => {
      cancelled = true;
      unlistenRef.current?.();
      unlistenRef.current = null;
    };
  }, [rf, cancelForScriptPage]);

  // ===========================
  //  Double-click → text node
  // ===========================

  const onDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.classList.contains('react-flow__pane')) return;
      const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      addTextNode(pos);
    },
    [rf, addTextNode],
  );

  return {
    addTextNode,
    isDragOver,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
    onDoubleClick,
  } as const;
}
