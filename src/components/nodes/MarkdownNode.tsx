/**
 * MarkdownNode 源节点 — 支持 .md 文件的编辑、预览与自动本地保存
 */
import { memo, useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { BaseNodeData } from '../../types';
import NodeLabel from './shared/NodeLabel';
import NodeToolbarShell from './shared/NodeToolbarShell';
import TextNodeToolbar from './shared/TextNodeToolbar';
import GooeyBtn from './shared/GooeyBtn';
import FullscreenOverlay from '../shared/FullscreenOverlay';
import { useNodeRename } from './shared/useNodeRename';
import { useSourceFileUpload } from './shared/useSourceFileUpload';
import { useAppStore } from '../../store/useAppStore';
import { saveBinaryToProjectData, readAssetTextFile, saveAssetTextFile, isFileMissing, type AssetTextSnapshot } from '../../services/fileService';
import { encodeAssetTextFile } from '../../services/fs/assetTextFiles';
import { getNativeProjectOwner } from '../../services/fs/core';
import { nativeProjectImportOptions } from '../../services/fs/projectFileStaging';
import { nativeTextFileShared } from '../../services/nodeTextFilePersistence';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation } from '../../services/canvasDerivationGuard';
import MarkdownEditor, { type MarkdownSourceEditor } from '../shared/MarkdownEditor';
import AnimatedButton from '../shared/AnimatedButton';
import { useComfyDomImageSources } from '../../hooks/useComfyDomImageSources';
import { useDeferredCanvasNodeBody } from '../../hooks/useDeferredCanvasNodeBody';
import { textNodeHeight } from '../../utils/num';
import ResizeHandle from './shared/ResizeHandle';
import { useT } from '../../i18n';
import type { MentionEditorHandle } from './shared/MentionEditor';
import NodeBodyMentionEditor, { NodeBodyPreview } from './shared/NodeBodyMentionEditor';

function MarkdownNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const updateNodeData = useAppStore((s) => s.updateNodeData);
  const updateNodeDataTransient = useAppStore((s) => s.updateNodeDataTransient);
  const commitToHistory = useAppStore((s) => s.commitToHistory);
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const isSingleSelection = useAppStore((s) => s.selectedNodeIds.length <= 1);
  const showToast = useAppStore((s) => s.showToast);

  // ── Edit / Preview toggle ──
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>(() => (
    data.output ? 'preview' : 'edit'
  ));

  // ── Fullscreen ──
  const [isFullscreen, setIsFullscreen] = useState(false);
  const { pending: previewPending, reveal: revealPreview } = useDeferredCanvasNodeBody(
    id, Boolean(selected) || isFullscreen || viewMode === 'edit' || !data.output,
  );
  const [saveStatus, setSaveStatus] = useState('编辑后自动保存');
  const contentEditActiveRef = useRef(false);
  const fullscreenEditorRef = useRef<MentionEditorHandle>(null);
  const previewRoot = useRef<HTMLDivElement>(null);
  useComfyDomImageSources(previewRoot);

  const finishContentEdit = useCallback(() => {
    if (!contentEditActiveRef.current) return;
    commitToHistory();
    contentEditActiveRef.current = false;
  }, [commitToHistory]);

  const handleOpenFullscreen = useCallback(() => {
    setIsFullscreen(true);
  }, []);

  const handleCloseFullscreen = useCallback(() => {
    if (fullscreenEditorRef.current?.dismissMenu?.()) return;
    finishContentEdit();
    setIsFullscreen(false);
  }, [finishContentEdit]);

  // ── Upload ──
  const { isUploading, handleUpload } = useSourceFileUpload('.md');

  // 仅独占的文档允许原地写入。共享文档的首次内容变更会获得自己的文件。
  const savedFileNameRef = useRef<string>((data.fileName as string) || `markdown-${id}.md`);

  const savedFilePathRef = useRef<string>((data.filePath as string) || '');
  const baselineRef = useRef<{ path: string; snapshot: AssetTextSnapshot } | null>(null);
  const baselineLoadRef = useRef<{ path: string; promise: Promise<AssetTextSnapshot> } | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef = useRef(true);
  useEffect(() => {
    const path = (data.filePath as string) || '';
    if (!path && !savedFilePathRef.current && data.fileName) savedFileNameRef.current = data.fileName;
    if (path && path !== savedFilePathRef.current) {
      savedFilePathRef.current = path;
      savedFileNameRef.current = (data.fileName as string) || `markdown-${id}.md`;
      baselineRef.current = null;
    }
    if (!path || baselineRef.current?.path === path || baselineLoadRef.current?.path === path) return;
    // 旧节点正文可能比磁盘更新；以打开时的真实磁盘摘要检测外部修改，
    // 不能把节点正文当成磁盘原文，也不能在失焦或撤销时用草稿替换基线。
    const load = { path, promise: readAssetTextFile(path) };
    baselineLoadRef.current = load;
    void load.promise.then((snapshot) => {
      if (activeRef.current && baselineLoadRef.current === load && savedFilePathRef.current === path) {
        baselineRef.current = { path, snapshot };
      }
    }, () => { /* 保存时沿用这个失败结果，展示具体错误，不静默重建或覆盖文件。 */ });
  }, [data.filePath, data.fileName, id]);
  useEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);

  const doSave = useCallback((content: string): Promise<void> => {
    const task = async () => {
      const state = useAppStore.getState();
      const node = state.nodes.find((entry) => entry.id === id);
      if (!activeRef.current || state.currentProjectId !== currentProjectId || node?.data.output !== content) return;
      const controller = new AbortController();
      const guard = registerCanvasDerivation(state, id, { onCancel: () => controller.abort() });
      if (!guard) return;
      setSaveStatus('正在自动保存…');
      let saveStep = '读取原文件';
      const native = currentProjectId && getNativeProjectOwner(currentProjectId);
      const assertCurrent = () => {
        const live = useAppStore.getState();
        const current = live.nodes.find((entry) => entry.id === id);
        if (!activeRef.current || !isCanvasDerivationFresh(guard, live)
          || current?.data.output !== content || current.data.filePath !== node.data.filePath) throw new Error('原画布已变化');
      };
      let publication: ReturnType<typeof nativeProjectImportOptions>;
      try {
        let path = savedFilePathRef.current;
        let detached = false;
        const recoveredMissingFile = !!path && await isFileMissing(path);
        if (recoveredMissingFile) {
          // 仅确认不存在时另建项目文件；权限失败与内容冲突不绕过原文件保护。
          savedFileNameRef.current = path.split(/[/\\]/).pop() || savedFileNameRef.current;
          path = '';
        }
        if (path) {
          let baseline = baselineRef.current?.path === path ? baselineRef.current.snapshot : null;
          if (!baseline) {
            baseline = baselineLoadRef.current?.path === path
              ? await baselineLoadRef.current.promise.catch(() => readAssetTextFile(path, controller.signal))
              : await readAssetTextFile(path, controller.signal);
          }
          if (!isCanvasDerivationFresh(guard, useAppStore.getState())) return;
          saveStep = '保存文件';
          if (native && currentProjectId && await nativeTextFileShared(currentProjectId, id, path, useAppStore.getState, controller.signal)) {
            const original = await readAssetTextFile(path, controller.signal);
            if (original.digest !== baseline.digest) throw new Error('磁盘文件已被修改，请保留草稿并重新载入后再保存');
            const { normalized, encoded } = encodeAssetTextFile(baseline, content);
            assertCurrent();
            if (normalized !== original.content) {
              publication = nativeProjectImportOptions(currentProjectId);
              if (!publication) throw new Error('无法确认文档所属画布');
              const result = await saveBinaryToProjectData(encoded, currentProjectId, savedFileNameRef.current,
                { ...publication, throwOnError: true, assertCurrent, signal: controller.signal });
              if (!result) throw new Error('当前环境无法保存本地文件');
              const saved = await readAssetTextFile(result.filePath, controller.signal);
              if (saved.content !== normalized || saved.bom !== baseline.bom) throw new Error('无法确认新文档内容');
              assertCurrent();
              detached = true;
              path = result.filePath;
              savedFilePathRef.current = path;
              baselineRef.current = { path, snapshot: saved };
            }
          } else {
            const saved = native
              ? await saveAssetTextFile(path, baseline, content, controller.signal, assertCurrent)
              : await saveAssetTextFile(path, baseline, content, controller.signal);
            baselineRef.current = { path, snapshot: saved };
          }
        } else {
          if (!currentProjectId || !isCanvasDerivationFresh(guard, useAppStore.getState())) return;
          saveStep = '创建项目文件';
          publication = nativeProjectImportOptions(currentProjectId);
          const result = await saveBinaryToProjectData(new TextEncoder().encode(content), currentProjectId, savedFileNameRef.current,
            publication ? { ...publication, throwOnError: true, assertCurrent, signal: controller.signal } : { throwOnError: true });
          if (!result) throw new Error('当前环境无法保存本地文件');
          path = result.filePath;
          // 运行时记住首次创建的文件，即使后续输入令本轮画布 revision 过期也不创建副本。
          if (!publication) savedFilePathRef.current = path;
          saveStep = '读取新文件确认';
          const saved = await readAssetTextFile(path);
          if (publication) {
            assertCurrent();
            if (saved.content !== content.replace(/\r\n/g, '\n')) throw new Error('无法确认新文档内容');
            savedFilePathRef.current = path;
          }
          baselineRef.current = { path, snapshot: saved };
        }
        const current = useAppStore.getState();
        if (isCanvasDerivationFresh(guard, current)) {
          const name = path.split(/[/\\]/).pop() || savedFileNameRef.current;
          savedFileNameRef.current = name;
          current.updateNodeDataTransient(id, { fileName: name, filePath: path, status: 'success',
            ...(detached || recoveredMissingFile ? { assetId: undefined, relativePath: undefined, storageRootRef: undefined } : {}) });
          publication?.staging.commit();
        }
        if (activeRef.current) setSaveStatus(recoveredMissingFile ? '原文件不存在，已恢复保存到项目目录' : '已自动保存');
      } catch (reason) {
        // Tauri IPC 通常拒绝为字符串，不能只识别 Error，否则真实文件错误会被吞掉。
        const detail = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason.trim() : '';
        if (activeRef.current) setSaveStatus(controller.signal.aborted
          ? '自动保存已中止，节点内容已保留'
          : `${saveStep}失败，节点内容已保留${detail ? `：${detail}` : ''}`);
      } finally {
        completeCanvasDerivation(guard);
        await publication?.staging.discard();
      }
    };
    const queued = saveQueueRef.current.catch(() => {}).then(task);
    saveQueueRef.current = queued;
    return queued;
  }, [currentProjectId, id]);

  const onUpload = useCallback(async () => {
    const initial = useAppStore.getState();
    const source = initial.nodes.find((node) => node.id === id);
    if (!source || initial.currentProjectId !== currentProjectId || initial.projectLoadStatus !== 'ready') return;
    const controller = new AbortController();
    const guard = registerCanvasDerivation(initial, id, { onCancel: () => controller.abort() });
    if (!guard) return;
    const isFresh = () => {
      const state = useAppStore.getState();
      const currentData = state.nodes.find((node) => node.id === id)?.data;
      return activeRef.current && !controller.signal.aborted && state.projectLoadStatus === 'ready'
        && state.switchingProjectName === null && !state.isCreatingProject && !state.isReturningToStartPage
        && isCanvasDerivationFresh(guard, state) && !!currentData
        && (['output', 'filePath', 'fileName', 'label', 'relativePath', 'assetId', 'assetSource'] as const)
          .every((field) => currentData[field] === source.data[field]);
    };
    try {
      const result = await handleUpload();
      if (!result || !isFresh()) return;
      // 桌面上传已复制到项目目录，dataUrl 是资产地址，必须从文件读取正文和保存基线。
      const snapshot = result.filePath ? await readAssetTextFile(result.filePath, controller.signal) : null;
      if (!isFresh()) return;
      let textContent = snapshot?.content;
      if (textContent === undefined) {
        if (!/^data:[^,]*;base64,/i.test(result.dataUrl)) throw new Error('上传结果缺少可读取的文本文件');
        const bytes = Uint8Array.from(atob(result.dataUrl.slice(result.dataUrl.indexOf(',') + 1)), (char) => char.charCodeAt(0));
        textContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/g, '\n');
        if (textContent.includes('\0')) throw new Error('文件包含二进制数据');
      }
      // 先结束旧文件的保存任务，避免迟到结果覆盖新文件的摘要基线。
      if (autoSaveTimer.current) { clearTimeout(autoSaveTimer.current); autoSaveTimer.current = null; }
      await saveQueueRef.current.catch(() => {});
      if (!isFresh()) return;
      savedFileNameRef.current = result.fileName;
      savedFilePathRef.current = result.filePath || '';
      baselineRef.current = result.filePath && snapshot ? { path: result.filePath, snapshot } : null;
      baselineLoadRef.current = null;
      updateNodeData(id, {
        output: textContent,
        fileName: result.fileName,
        filePath: result.filePath,
        relativePath: undefined,
        assetId: undefined,
        assetSource: undefined,
        label: result.fileName,
        status: 'success',
        nodeHeight: textNodeHeight(textContent.split('\n').length, 160),
      });
      if (result.filePath) setSaveStatus('已自动保存');
      else void doSave(textContent);
    } catch {
      if (isFresh()) showToast(t('文件读取失败'), 'error');
    } finally { completeCanvasDerivation(guard); }
  }, [id, currentProjectId, handleUpload, updateNodeData, doSave, showToast, t]);

  useEffect(() => () => {
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
  }, []);

  // ── Resize（四角 + 四边，Shift 锁比例；逻辑统一在 ResizeHandle 内）──
  const nodeWidth = (data.nodeWidth as number) || 280;
  const nodeHeight = (data.nodeHeight as number) || 200;

  const handleResize = useCallback(
    (newWidth: number, newHeight: number) => {
      updateNodeDataTransient(id, {
        nodeWidth: newWidth,
        nodeHeight: newHeight,
      } as Partial<BaseNodeData>);
    },
    [id, updateNodeDataTransient],
  );

  // ── Content change (edit mode) with debounced auto-save ──
  const handleContentChange = useCallback(
    (value: string) => {
      setSaveStatus('未保存 · 即将自动保存');
      if (!contentEditActiveRef.current) {
        commitToHistory();
        contentEditActiveRef.current = true;
      }
      updateNodeDataTransient(id, { output: value } as Partial<BaseNodeData>);

      // debounce auto-save: 1.5s after last keystroke
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(() => {
        autoSaveTimer.current = null;
        doSave(value);
      }, 1500);
    },
    [commitToHistory, doSave, id, updateNodeDataTransient],
  );

  const handleToolbarOutputChange = useCallback((value: string) => {
    handleContentChange(value);
    finishContentEdit();
  }, [handleContentChange, finishContentEdit]);

  const output = data.output || '';
  const fullscreenSource = useMemo<MarkdownSourceEditor>(() => ({
    getInput: () => fullscreenEditorRef.current?.textInput ?? null,
    render: ({ value, onChange, onBlur, readOnly, label }) => (
      <NodeBodyMentionEditor ref={fullscreenEditorRef} nodeId={id} value={value}
        onChange={onChange} onBlur={onBlur} disabled={readOnly} ariaLabel={label}
        className="min-h-full" />
    ),
  }), [id]);
  const renderFullscreenPreview = useCallback((value: string, markdown: boolean) => (
    value ? <NodeBodyPreview value={value} markdown={markdown} /> : <p>{t('暂无内容')}</p>
  ), [t]);

  const { displayLabel, handleRename } = useNodeRename(id, data, t('Markdown 文档'));
  const handleMarkdownRename = useCallback((newName: string) => {
    if (autoSaveTimer.current) {
      clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = null;
      const node = useAppStore.getState().nodes.find((entry) => entry.id === id);
      if (node) void doSave((node.data.output as string) || '');
    }
    const rename = async () => {
      const state = useAppStore.getState();
      if (!activeRef.current || state.currentProjectId !== currentProjectId || !state.nodes.some((entry) => entry.id === id)) return;
      const previousPath = savedFilePathRef.current;
      await handleRename(newName);
      const current = useAppStore.getState();
      const node = current.nodes.find((entry) => entry.id === id);
      if (!activeRef.current || current.currentProjectId !== currentProjectId || !node) return;
      const path = (node.data.filePath as string) || '';
      savedFileNameRef.current = (node.data.fileName as string) || savedFileNameRef.current;
      if (path !== savedFilePathRef.current) {
        savedFilePathRef.current = path;
        baselineLoadRef.current = null;
        baselineRef.current = baselineRef.current?.path === previousPath
          ? { path, snapshot: baselineRef.current.snapshot } : null;
      }
    };
    const queued = saveQueueRef.current.catch(() => {}).then(rename);
    saveQueueRef.current = queued;
    void queued;
  }, [currentProjectId, doSave, handleRename, id]);

  return (
    <>
    <div className="node-wrapper relative" style={{ width: nodeWidth }}>
      <NodeToolbarShell visible={selected && isSingleSelection}>
        <TextNodeToolbar nodeId={id} data={data} onChangeOutput={handleToolbarOutputChange} onFullscreen={handleOpenFullscreen} />
      </NodeToolbarShell>
      <NodeLabel
        kind="ai-markdown"
        label={displayLabel}
        displayId={data.displayId as number | undefined}
        nodeId={id}
        onRename={handleMarkdownRename}
      />

      <div
        className={`node markdown-node ${selected ? 'selected' : ''}`}
        style={{ height: nodeHeight }}
      >
        {/* Toolbar */}
        <div className="markdown-node-toolbar">
          <div className="flex items-center gap-1">
            <AnimatedButton
              type="button"
              className={`markdown-mode-btn${viewMode === 'edit' ? ' active' : ''}`}
              onClick={(e) => { e.stopPropagation(); setViewMode('edit'); }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
            </AnimatedButton>
            <AnimatedButton
              type="button"
              className={`markdown-mode-btn${viewMode === 'preview' ? ' active' : ''}`}
              onClick={(e) => { e.stopPropagation(); revealPreview(); setViewMode('preview'); }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
                <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
              </svg>
            </AnimatedButton>
          </div>
          <div className="flex items-center gap-1">
            <AnimatedButton
              type="button"
              className="markdown-mode-btn"
              disabled={isUploading}
              onClick={(e) => { e.stopPropagation(); onUpload(); }}
              data-tooltip={t('上传 .md 文件')}
            >
              {isUploading ? (
                <div className="spinner-sm" />
              ) : (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              )}
            </AnimatedButton>
          </div>
        </div>

        {/* Content area */}
        <div ref={previewRoot} className="markdown-node-content">
          {viewMode === 'edit' ? (
            <NodeBodyMentionEditor
              nodeId={id}
              className="nodrag nowheel markdown-edit-area min-h-0 overflow-y-auto text-selection-source"
              value={output}
              onChange={handleContentChange}
              onBlur={finishContentEdit}
              ariaLabel={t('Markdown 文档')}
              placeholder={t('# Markdown 文档&#10;&#10;点击上方按钮上传 .md 文件，或直接在此编辑…').replaceAll('&#10;', '\n')}
            />
          ) : (
            <div
              className="markdown-preview-area nowheel"
              aria-busy={previewPending ? true : undefined}
              onPointerDown={previewPending ? (event) => {
                if (event.button === 0) revealPreview();
              } : undefined}
            >
              {output ? (
                previewPending ? null : <NodeBodyPreview value={output} markdown />
              ) : (
                <div className="node-preview-placeholder">
                  {t('暂无内容 — 切换到编辑模式开始写作')}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Status bar */}
        <span className="text-node-wordcount">
          {output.length.toLocaleString()} {t('字')}
        </span>

        <Handle type="source" position={Position.Left} id="left" className="node-handle handle-source handle-text">
          <GooeyBtn className="gooey-btn-left" hue={270} />
        </Handle>
        <Handle type="source" position={Position.Right} id="right" className="node-handle handle-source handle-text">
          <GooeyBtn className="gooey-btn-right" hue={270} />
        </Handle>
      </div>

      <ResizeHandle
        nodeId={id}
        currentWidth={nodeWidth}
        currentHeight={nodeHeight}
        minWidth={240}
        minHeight={140}
        onResizeStart={commitToHistory}
        onResizeEnd={commitToHistory}
        onResize={handleResize}
      />
    </div>

    {/* Fullscreen overlay */}
    <FullscreenOverlay
      isOpen={isFullscreen}
      onClose={handleCloseFullscreen}
      title={(data.label as string) || t('Markdown 文档')}
      panelWidth="min(96vw, 1400px)"
      bodyClassName="min-h-0"
      unmountOnClose
    >
      <div className="flex h-[78vh] min-h-0 flex-col">
        <MarkdownEditor value={output} onChange={handleContentChange} onBlur={finishContentEdit}
          initialMode="split" status={saveStatus} sourceEditor={fullscreenSource}
          renderPreview={renderFullscreenPreview} onSave={() => {
            if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
            autoSaveTimer.current = null;
            void doSave(output);
          }} />
      </div>
    </FullscreenOverlay>
    </>
  );
}

export default memo(MarkdownNode);
