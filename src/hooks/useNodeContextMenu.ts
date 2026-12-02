/**
 * useNodeContextMenu 节点右键菜单 Hook — 管理节点上右键弹出操作菜单的显示/隐藏，处理复制、剪切、创建副本、删除
 */
import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { useAppStore } from '../store/useAppStore';
import { getActiveTextSelection, isTextSelectionCurrent, type ActiveTextSelection } from '../utils/textSelection';
import { startNodeRename } from '../utils/nodeRename';
import {
  ensureGroupFolder,
  openDirectoryInFileManager,
  revealFileInFolder,
  openInJianying,
  openInPhotoshop,
  openInPremiere,
  saveNodeOutputToFile,
} from '../services/fileService';
import { copyImage as copyImageToClipboard, copyFile as copyFileToClipboard, copyText } from '../services/clipboardService';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation } from '../services/canvasDerivationGuard';
import { hasVideoSource, isEditableMediaNode, openVideoEditorForNodes } from '../services/videoEditorService';
import type { BaseNodeData, NodeType } from '../types';
import type { Node as RFNode } from '@xyflow/react';
import { isEligibleCharacterReferenceNode, isEligibleCharacterVoiceNode } from '../store/store.dramaAssets';
import { useT } from '../i18n';
import { executeNodePluginTool, getAvailableNodePluginTools } from '../services/plugins/pluginRuntime';
import type { AvailableNodePluginTool } from '../types/plugin';
import type { NodeContextMenuProps } from '../components/canvas/NodeContextMenu';

export interface NodeContextMenuState {
  visible: boolean;
  position: { x: number; y: number };
  nodeId: string | null;
  textSelection: (ActiveTextSelection & { projectId: string | null; output: string }) | null;
}

/** 右键入口改为弹窗执行的插件工具。 */
export interface PendingPluginTool {
  tool: AvailableNodePluginTool;
  nodeId: string;
}

/**
 * 声明了 dialog 的工具统一打开宿主弹窗：自定义 UI 与声明式表单均保持一致的主窗口交互。
 */
function requiresPluginDialog(tool: AvailableNodePluginTool): boolean {
  return Boolean(tool.tool.dialog);
}

/** textarea 会把 CRLF 显示成一个换行，写回时换算成原文里的位置。 */
function sourceTextOffset(output: string, offset: number): number {
  for (const lineBreak of output.matchAll(/\r\n/g)) {
    if (lineBreak.index >= offset) break;
    offset++;
  }
  return offset;
}

export function useNodeContextMenu() {
  const t = useT();
  const nodes = useAppStore((s) => s.nodes);
  const selectedNodeIds = useAppStore((s) => s.selectedNodeIds);
  const copySelectedNodes = useAppStore((s) => s.copySelectedNodes);
  const duplicateSelectedNodes = useAppStore((s) => s.duplicateSelectedNodes);
  const deleteNode = useAppStore((s) => s.deleteNode);
  const ungroupSelectedNodes = useAppStore((s) => s.ungroupSelectedNodes);
  const setSelectedNodeIds = useAppStore((s) => s.setSelectedNodeIds);
  const convertImageNodeKind = useAppStore((s) => s.convertImageNodeKind);
  const installedPlugins = useAppStore((s) => s.installedPlugins);

  const [menu, setMenu] = useState<NodeContextMenuState>({
    visible: false,
    position: { x: 0, y: 0 },
    nodeId: null,
    textSelection: null,
  });
  const [characterCaptureNodeId, setCharacterCaptureNodeId] = useState<string | null>(null);
  const [pendingPluginTool, setPendingPluginTool] = useState<PendingPluginTool | null>(null);
  const saveAsRuntimeRef = useRef<{ controller: AbortController; saving: boolean; lastProgressAt: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const closePluginToolDialog = useCallback(() => setPendingPluginTool(null), []);
  const cancelSaveAsDownload = useCallback(() => {
    if (saveAsRuntimeRef.current?.saving) return;
    saveAsRuntimeRef.current?.controller.abort();
    useAppStore.getState().setNodeOutputDownload(null);
  }, []);

  useEffect(() => () => {
    if (!saveAsRuntimeRef.current) return;
    saveAsRuntimeRef.current?.controller.abort();
    saveAsRuntimeRef.current = null;
    useAppStore.getState().setNodeOutputDownload(null);
  }, []);

  const closeMenu = useCallback(() => {
    setMenu({ visible: false, position: { x: 0, y: 0 }, nodeId: null, textSelection: null });
  }, []);

  // Close on click outside or Escape
  useEffect(() => {
    if (!menu.visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu();
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element;
      if (menuRef.current?.contains(target)) return;
      if (target.closest('.canvas-ctx-menu') || target.closest('.node-ctx-menu')) return;
      closeMenu();
    };
    document.addEventListener('keydown', onKey);
    // 捕获阶段监听：传统交互模式下左键平移会被 React Flow(d3-zoom)在 pane 上 stopPropagation，
    // 冒泡阶段的 document 监听收不到事件，必须在捕获阶段先于其触发才能关闭菜单。
    document.addEventListener('mousedown', onClick, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick, true);
    };
  }, [menu.visible, closeMenu]);

  const openMenu = useCallback(
    (e: React.MouseEvent, node: RFNode<BaseNodeData>) => {
      e.preventDefault();
      e.stopPropagation();
      const selection = getActiveTextSelection(node.id);
      // 右键落在已有多选内时保留整个选择（同主流应用），
      // 否则收敛到该节点，让复制/剪切仍作用在它身上
      const state = useAppStore.getState();
      const currentSelection = state.selectedNodeIds;
      const keepSelection = currentSelection.length > 1 && currentSelection.includes(node.id);
      if (!keepSelection) setSelectedNodeIds([node.id]);
      setMenu({
        visible: true,
        position: { x: e.clientX, y: e.clientY },
        nodeId: node.id,
        textSelection: selection ? {
          ...selection,
          projectId: state.currentProjectId,
          output: state.nodes.find((item) => item.id === node.id)?.data.output ?? '',
        } : null,
      });
    },
    [setSelectedNodeIds],
  );

  // ── Copy ──
  const handleCopy = useCallback(() => {
    const copied = copySelectedNodes();
    closeMenu();
    if (copied) useAppStore.getState().showToast(t('节点已复制'));
  }, [copySelectedNodes, closeMenu, t]);

  // ── Cut: copy + delete ──
  const handleCut = useCallback(() => {
    if (!menu.nodeId) return;
    if (!copySelectedNodes()) { closeMenu(); return; }
    deleteNode(menu.nodeId);
    closeMenu();
    useAppStore.getState().showToast(t('节点已剪切'));
  }, [menu.nodeId, copySelectedNodes, deleteNode, closeMenu, t]);

  // ── Text selection copy/cut ──
  const handleTextClipboard = useCallback(async (cut: boolean) => {
    const { nodeId, textSelection } = menu;
    if (!nodeId || !textSelection) return;
    const { start, end, text, sourceText, projectId, output } = textSelection;
    const state = useAppStore.getState();
    const matchesSource = (current: typeof state) => current.currentProjectId === projectId
      && current.projectWorkspaceView !== 'script'
      && current.nodes.find((node) => node.id === nodeId)?.data.output === output;
    const sameOutput = sourceText === output || sourceText === output.replace(/\r\n?/g, '\n');
    const guard = cut && matchesSource(state) && sameOutput && isTextSelectionCurrent(textSelection)
      ? registerCanvasDerivation(state, nodeId) : null;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    closeMenu();
    if (cut && !guard) {
      state.showToast(t('画布已变化，请重新复制'), 'error');
      return;
    }
    try {
      if (!await copyText(text)) {
        state.showToast(t('复制失败'), 'error');
        return;
      }
      const latest = useAppStore.getState();
      if (guard && (!matchesSource(latest) || !isTextSelectionCurrent(textSelection) || !isCanvasDerivationFresh(guard, latest))) {
        latest.showToast(t('画布已变化，请重新复制'), 'error');
        return;
      }
      if (guard) {
        const from = sourceText === output ? start : sourceTextOffset(output, start);
        const to = sourceText === output ? end : sourceTextOffset(output, end);
        latest.updateNodeData(nodeId, { output: output.slice(0, from) + output.slice(to) });
      }
      if (latest.clipboard === state.clipboard) useAppStore.setState({ clipboard: { nodes: [], groups: [], projectId: null } });
      if (range && selection?.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges();
      latest.showToast(t(cut ? '已剪切选中文字' : '已复制选中文字'));
    } finally {
      if (guard) completeCanvasDerivation(guard);
    }
  }, [menu, closeMenu, t]);

  // ── Duplicate ──
  const handleDuplicate = useCallback(() => {
    if (!menu.nodeId || !nodes.some((node) => node.id === menu.nodeId)) return;
    closeMenu();
    void duplicateSelectedNodes();
  }, [menu.nodeId, nodes, duplicateSelectedNodes, closeMenu]);

  const handleRename = useCallback(() => {
    if (!menu.nodeId) return;
    closeMenu();
    startNodeRename(menu.nodeId);
  }, [menu.nodeId, closeMenu]);

  // ── Ungroup ──
  const handleUngroup = useCallback(() => {
    if (!menu.nodeId) return;
    ungroupSelectedNodes();
    closeMenu();
    useAppStore.getState().showToast(t('已解除分组'));
  }, [menu.nodeId, ungroupSelectedNodes, closeMenu, t]);

  // ── Delete ──
  const handleDelete = useCallback(() => {
    if (!menu.nodeId) return;
    const state = useAppStore.getState();
    if (state.selectedNodeIds.length > 1 && state.selectedNodeIds.includes(menu.nodeId)) {
      if (!state.deleteSelectedCanvasElements()) return;
    } else {
      deleteNode(menu.nodeId);
    }
    closeMenu();
    state.showToast(t('节点已删除'));
  }, [menu.nodeId, deleteNode, closeMenu, t]);

  // ── 打开文件所在位置 ──
  const mediaTypes: NodeType[] = [
    'ai-image', 'ai-video', 'ai-audio', 'ai-panorama',
    'source-image', 'source-video', 'source-audio',
    'ai-markdown', 'ai-storyboard', 'ai-animation',
  ];
  const currentNode = nodes.find((n) => n.id === menu.nodeId);
  const nodeType = (currentNode?.type) as NodeType | undefined;
  const nodeData = currentNode?.data as BaseNodeData | undefined;
  const showRename = nodeType != null
    && !['group', 'canvas-note', 'plugin-node', 'ai-app'].includes(nodeType);
  const pluginTools = getAvailableNodePluginTools(installedPlugins, nodeType);
  const isNodeLocked = currentNode?.draggable === false;
  const actionMediaIdentity = [nodeData?.fileName, nodeData?.filePath, nodeData?.imageUrl]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  const hasCharacterActionMedia = Boolean(nodeData?.videoUrl)
    || /(?:^|[./\\])[^?#]*\.gif(?:[?#]|$)/i.test(actionMediaIdentity)
    || nodeData?.imageUrl?.startsWith('data:image/gif') === true;
  const showAddToCharacter = isEligibleCharacterReferenceNode(currentNode)
    || isEligibleCharacterVoiceNode(currentNode)
    || hasCharacterActionMedia;
  const isImageNote = nodeType === 'canvas-note' && nodeData?.note?.kind === 'image';
  const isImageNode = nodeType === 'ai-image' || nodeType === 'source-image';
  const showImageConversion = (isImageNote || isImageNode)
    && !!(nodeData?.imageUrl || nodeData?.thumbnailUrl);
  const imageConversionLabel = isImageNote ? t('转换为图片节点') : t('转换为图片笔记');

  const handleConvertImage = useCallback(() => {
    if (!menu.nodeId) return;
    const result = convertImageNodeKind(menu.nodeId);
    closeMenu();
    const store = useAppStore.getState();
    if (result === 'connected') {
      store.showToast(t('该图片节点存在连线，请先断开连线'), 'error');
      return;
    }
    if (result === 'to-note') store.showToast(t('已转换为图片笔记'));
    if (result === 'to-node') store.showToast(t('已转换为图片节点'));
  }, [closeMenu, convertImageNodeKind, menu.nodeId, t]);

  const handleToggleLock = useCallback(() => {
    if (!menu.nodeId) return;
    const store = useAppStore.getState();
    const node = store.nodes.find((candidate) => candidate.id === menu.nodeId);
    if (!node) return;

    // 多选时整批锁定/解锁；锁定分组同时锁定组内子节点
    const picked = store.selectedNodeIds.includes(menu.nodeId)
      ? store.selectedNodeIds
      : [menu.nodeId];
    const targets = new Set(picked);
    for (const candidate of store.nodes) {
      if (candidate.parentId && targets.has(candidate.parentId)) targets.add(candidate.id);
    }

    const nextLocked = node.draggable !== false;
    store.commitToHistory();
    store.setNodes(store.nodes.map((candidate) => targets.has(candidate.id)
      ? { ...candidate, draggable: nextLocked ? false : undefined }
      : candidate));
    closeMenu();
    store.showToast(nextLocked ? t('节点已锁定') : t('节点已解锁'));
  }, [closeMenu, menu.nodeId, t]);

  // ── 分组：在系统文件管理器中打开分组文件夹 ──
  const handleOpenGroupFolder = useCallback(async () => {
    const store = useAppStore.getState();
    const node = store.nodes.find((n) => n.id === menu.nodeId);
    const gid = (node?.data as BaseNodeData | undefined)?.groupId as string | undefined;
    const group = store.groups.find((g) => g.id === (gid ?? menu.nodeId));
    closeMenu();
    if (!group) return;
    const dir = await ensureGroupFolder(store.currentProjectId, group.name);
    if (!dir) {
      store.showToast(t('无法打开文件位置'));
      return;
    }
    try {
      await openDirectoryInFileManager(dir);
    } catch {
      store.showToast(t('无法打开文件位置'));
    }
  }, [closeMenu, menu.nodeId, t]);

  const handleAddToCharacter = useCallback(() => {
    if (!menu.nodeId) return;
    setCharacterCaptureNodeId(menu.nodeId);
    closeMenu();
  }, [closeMenu, menu.nodeId]);

  const closeCharacterCapture = useCallback(() => {
    setCharacterCaptureNodeId(null);
  }, []);
  const showInFolder = menu.nodeId != null
    && nodeType != null
    && mediaTypes.includes(nodeType)
    && !!nodeData?.filePath;

  const handleShowInFolder = useCallback(async () => {
    if (!menu.nodeId) return;
    const node = nodes.find((n) => n.id === menu.nodeId);
    const fp = (node?.data as BaseNodeData | undefined)?.filePath;
    if (!fp) {
      useAppStore.getState().showToast(t('无法找到文件路径'));
      closeMenu();
      return;
    }
    try {
      await revealFileInFolder(fp);
      closeMenu();
      useAppStore.getState().showToast(t('已打开文件位置'));
    } catch {
      useAppStore.getState().showToast(t('无法打开文件位置'));
      closeMenu();
    }
  }, [menu.nodeId, nodes, closeMenu, t]);

  // ── 复制文件路径 ──
  const handleCopyFilePath = useCallback(async () => {
    const store = useAppStore.getState();
    const filePath = store.nodes.find((node) => node.id === menu.nodeId)?.data.filePath;
    closeMenu();
    if (!filePath) {
      store.showToast(t('无法找到文件路径'), 'error');
      return;
    }
    const copied = await copyText(filePath);
    store.showToast(copied ? t('文件路径已复制') : t('复制失败'), copied ? undefined : 'error');
  }, [menu.nodeId, closeMenu, t]);

  // ── 在 Photoshop 中打开 ──
  const openInPSTypes: NodeType[] = [
    'ai-image', 'source-image', 'ai-storyboard', 'ai-animation',
  ];
  const showOpenInPS = menu.nodeId != null
    && nodeType != null
    && openInPSTypes.includes(nodeType)
    && !!nodeData?.filePath;

  const handleOpenInPS = useCallback(async () => {
    if (!menu.nodeId) return;
    const node = nodes.find((n) => n.id === menu.nodeId);
    const fp = (node?.data as BaseNodeData | undefined)?.filePath;
    if (!fp) {
      useAppStore.getState().showToast(t('无法找到文件路径'));
      closeMenu();
      return;
    }
    try {
      const photoshopPath = useAppStore.getState().config.photoshopPath;
      await openInPhotoshop(fp, photoshopPath);
      closeMenu();
      useAppStore.getState().showToast(t('已在 Photoshop 中打开'));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : t('打开失败');
      useAppStore.getState().showToast(message, 'error');
      closeMenu();
    }
  }, [menu.nodeId, nodes, closeMenu, t]);

  // ── 在视频编辑器中打开 ──
  const openInVideoEditorTypes: NodeType[] = ['ai-video', 'source-video'];
  const showOpenInVideoEditor = menu.nodeId != null
    && nodeType != null
    && openInVideoEditorTypes.includes(nodeType)
    && !!nodeData?.filePath;

  const handleOpenInVideoEditor = useCallback(async (editor: 'jianying' | 'premiere') => {
    if (!menu.nodeId) return;
    const node = nodes.find((candidate) => candidate.id === menu.nodeId);
    const filePath = (node?.data as BaseNodeData | undefined)?.filePath;
    if (!filePath) {
      useAppStore.getState().showToast(t('无法找到文件路径'));
      closeMenu();
      return;
    }

    const state = useAppStore.getState();
    try {
      if (editor === 'jianying') {
        await openInJianying(filePath, state.config.jianyingPath);
        state.showToast(t('已在剪映中打开'));
      } else {
        await openInPremiere(filePath, state.config.premierePath);
        state.showToast(t('已在 Premiere Pro 中打开'));
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : t('打开失败');
      state.showToast(message, 'error');
    } finally {
      closeMenu();
    }
  }, [menu.nodeId, nodes, closeMenu, t]);

  // ── 内置视频编辑器（独立窗口）──
  // 右键点在多选内时，把整批可用素材（视频 + 图片）一起送进时间轴
  const editVideoNodes = useMemo(() => {
    if (!menu.nodeId) return [];
    const clicked = nodes.find((candidate) => candidate.id === menu.nodeId);
    if (!clicked) return [];
    const batch = selectedNodeIds.length > 1 && selectedNodeIds.includes(menu.nodeId)
      // 按当前选择顺序取节点，保证时间轴排布与用户的选择次序一致
      ? selectedNodeIds
        .map((id) => nodes.find((candidate) => candidate.id === id))
        .filter((candidate): candidate is RFNode<BaseNodeData> => !!candidate)
      : [clicked];
    return batch
      .map((node) => ({ id: node.id, type: node.type, data: node.data }))
      .filter(isEditableMediaNode);
  }, [menu.nodeId, nodes, selectedNodeIds]);

  const showEditVideo = editVideoNodes.length > 0 && hasVideoSource(editVideoNodes);
  const editVideoLabel = editVideoNodes.length > 1
    ? t('编辑视频（{count} 个素材）', { count: editVideoNodes.length })
    : t('编辑视频');

  const handleEditVideo = useCallback(async () => {
    const store = useAppStore.getState();
    try {
      await openVideoEditorForNodes({
        projectId: store.currentProjectId ?? '',
        nodes: editVideoNodes,
        theme: store.config.theme === 'light' ? 'light' : 'dark',
      });
    } catch (err: unknown) {
      store.showToast(err instanceof Error ? err.message : t('打开视频编辑器失败'), 'error');
    } finally {
      closeMenu();
    }
  }, [closeMenu, editVideoNodes, t]);

  const handleOpenInJianying = useCallback(
    () => handleOpenInVideoEditor('jianying'),
    [handleOpenInVideoEditor],
  );
  const handleOpenInPremiere = useCallback(
    () => handleOpenInVideoEditor('premiere'),
    [handleOpenInVideoEditor],
  );

  // ── 文件另存为 ──
  const saveAsTypes: NodeType[] = [
    'ai-text', 'ai-image', 'ai-video', 'ai-audio',
    'ai-markdown', 'ai-panorama',
    'source-image', 'source-video', 'source-audio',
  ];
  const showSaveAs = menu.nodeId != null
    && nodeType != null
    && saveAsTypes.includes(nodeType)
    && (!!nodeData?.filePath || !!nodeData?.imageUrl || !!nodeData?.videoUrl || !!nodeData?.audioUrl || !!nodeData?.output);

  const handleSaveAs = useCallback(async () => {
    if (!menu.nodeId || saveAsRuntimeRef.current) return;
    const node = nodes.find((n) => n.id === menu.nodeId);
    const data = node?.data as BaseNodeData | undefined;
    if (!data) {
      useAppStore.getState().showToast(t('无法读取节点数据'));
      closeMenu();
      return;
    }

    const mediaUrl = data.imageUrl || data.videoUrl || data.audioUrl || undefined;
    const runtime = { controller: new AbortController(), saving: false, lastProgressAt: 0 };
    saveAsRuntimeRef.current = runtime;
    const fileName = (data.fileName || data.label || t('节点文件')).split(/[/\\]/).pop() || t('节点文件');
    closeMenu();
    try {
      const result = await saveNodeOutputToFile({
        filePath: data.filePath,
        mediaUrl,
        textOutput: data.output,
        nodeType: nodeType!,
        fileName: data.fileName || data.label,
        signal: runtime.controller.signal,
        onProgress: (progress) => {
          if (saveAsRuntimeRef.current !== runtime || runtime.controller.signal.aborted) return;
          runtime.saving = progress.phase === 'saving';
          const now = Date.now();
          if (progress.transferredBytes === 0 || runtime.saving || now - runtime.lastProgressAt >= 100) {
            runtime.lastProgressAt = now;
            useAppStore.getState().setNodeOutputDownload({ ...progress, fileName });
          }
        },
      });
      if (result && !runtime.controller.signal.aborted) {
        useAppStore.getState().showToast(t('文件已保存'));
      }
    } catch {
      if (!runtime.controller.signal.aborted) useAppStore.getState().showToast(t('文件保存失败'));
    } finally {
      if (saveAsRuntimeRef.current === runtime) {
        saveAsRuntimeRef.current = null;
        useAppStore.getState().setNodeOutputDownload(null);
      }
    }
  }, [menu.nodeId, nodeType, nodes, closeMenu, t]);

  // ── 复制媒体（系统剪贴板）──
  // 图像节点复制位图到剪贴板；视频/音频节点复制文件到剪贴板（CF_HDROP，可在资源管理器粘贴）。
  const copyMediaTypes: NodeType[] = ['ai-image', 'ai-video', 'ai-audio'];
  const showCopyMedia = menu.nodeId != null
    && nodeType != null
    && copyMediaTypes.includes(nodeType)
    && (!!nodeData?.imageUrl || !!nodeData?.videoUrl || !!nodeData?.audioUrl);
  const copyMediaLabel = nodeType === 'ai-image'
    ? t('复制图像')
    : nodeType === 'ai-video'
      ? t('复制视频')
      : t('复制音频');

  const handleCopyMedia = useCallback(async () => {
    if (!menu.nodeId) return;
    const node = nodes.find((n) => n.id === menu.nodeId);
    const data = node?.data as BaseNodeData | undefined;
    if (!data) { closeMenu(); return; }
    const toast = useAppStore.getState().showToast.bind(useAppStore.getState());

    let ok: boolean;
    try {
      if (nodeType === 'ai-image') {
        const imageUrl = data.imageUrl || data.thumbnailUrl;
        if (!imageUrl) { toast(t('没有可用的图片'), 'error'); closeMenu(); return; }
        ok = await copyImageToClipboard(imageUrl, {
          filePath: data.filePath,
          projectId: useAppStore.getState().currentProjectId,
        });
      } else {
        const filePath = data.filePath;
        if (!filePath) { toast(t('该节点没有本地文件，无法复制'), 'error'); closeMenu(); return; }
        ok = await copyFileToClipboard(filePath);
      }
      toast(ok ? t('已{label}到剪贴板', { label: copyMediaLabel }) : t('复制失败'), ok ? undefined : 'error');
    } catch {
      toast(t('复制失败'), 'error');
    }
    closeMenu();
  }, [menu.nodeId, nodes, nodeType, copyMediaLabel, closeMenu, t]);

  const handlePluginTool = useCallback((pluginId: string, toolId: string) => {
    if (!menu.nodeId) return;
    const nodeId = menu.nodeId;
    const state = useAppStore.getState();
    const current = state.nodes.find((node) => node.id === nodeId);
    const available = getAvailableNodePluginTools(
      state.installedPlugins,
      current?.data.type,
    ).find((item) => item.pluginId === pluginId && item.tool.id === toolId);
    closeMenu();
    if (!available) {
      state.showToast(t('插件工具已不可用'), 'error');
      return;
    }
    if (requiresPluginDialog(available)) {
      setPendingPluginTool({ tool: available, nodeId });
      return;
    }
    void executeNodePluginTool(available, nodeId).catch((error) => {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : t('插件工具执行失败'),
        'error',
      );
    });
  }, [closeMenu, menu.nodeId, t]);

  const isGroupNode = !!menu.nodeId && nodes.some((node) => node.id === menu.nodeId && node.type === 'group');
  const menuProps: NodeContextMenuProps = {
    visible: menu.visible,
    position: menu.position,
    menuRef,
    onCopy: handleCopy,
    onCut: handleCut,
    hasTextSelection: menu.textSelection != null,
    onCopyText: () => handleTextClipboard(false),
    onCutText: () => handleTextClipboard(true),
    onDuplicate: handleDuplicate,
    onRename: showRename ? handleRename : undefined,
    onToggleLock: handleToggleLock,
    isLocked: isNodeLocked,
    onConvertImage: showImageConversion ? handleConvertImage : undefined,
    imageConversionLabel,
    onAddToCharacter: showAddToCharacter ? handleAddToCharacter : undefined,
    onUngroup: isGroupNode ? handleUngroup : undefined,
    onOpenGroupFolder: isGroupNode ? handleOpenGroupFolder : undefined,
    onDelete: handleDelete,
    onShowInFolder: showInFolder ? handleShowInFolder : undefined,
    onCopyFilePath: showInFolder ? handleCopyFilePath : undefined,
    onSaveAs: showSaveAs ? handleSaveAs : undefined,
    onOpenInPS: showOpenInPS ? handleOpenInPS : undefined,
    onEditVideo: showEditVideo ? handleEditVideo : undefined,
    editVideoLabel,
    onOpenInJianying: showOpenInVideoEditor ? handleOpenInJianying : undefined,
    onOpenInPremiere: showOpenInVideoEditor ? handleOpenInPremiere : undefined,
    onCopyMedia: showCopyMedia ? handleCopyMedia : undefined,
    copyMediaLabel,
    pluginTools,
    onPluginTool: handlePluginTool,
  };
  return {
    menuProps,
    openMenu,
    cancelSaveAsDownload,
    characterCaptureNodeId,
    closeCharacterCapture,
    pendingPluginTool,
    closePluginToolDialog,
  };
}
