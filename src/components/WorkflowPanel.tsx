/**
 * WorkflowPanel 工作流面板 — 管理 RunningHUB 工作流定义，支持导入 JSON、分类筛选、拖放到画布
 * 使用 framer-motion 驱动面板进出场动画
 */
import { t, useT } from '../i18n';

import { useState, useRef, useEffect, useCallback } from 'react';
import { Image as ImageIcon, Music2, Star, Video } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore, generateId } from '../store/useAppStore';
import type { WorkflowDefinition, WorkflowCategory, WorkflowIONode, WorkflowIONodeType } from '../types';
import { extractComfyUIIONodes, openComfyUIWorkflowEditor } from '../services/comfyUIWindowService';
import { comfyBaseUrlFor, DEFAULT_COMFY_URL } from '../services/comfyWorkflow/comfyServers';
import PopupCloseButton from './shared/PopupCloseButton';
import Select from './shared/Select';
import RunningHubWorkflowImport from './runninghub/RunningHubWorkflowImport';
import { workflowInputNodes } from '../services/runninghubWorkflowService';
import { workflowPromptRoles } from '../services/comfyWorkflow/comfyPromptRoles';
import { readBinaryFile } from '../services/fileService';
import { nativeDropClientPosition } from '../utils/nativeDropPosition';
import { managerBackdropVariants, managerPanelVariants } from '../utils/motion';

const CATEGORIES: { value: WorkflowCategory; label: string }[] = [
  { value: 'ai-text', label: '生成文本' },
  { value: 'ai-image', label: '生成图像' },
  { value: 'ai-video', label: '生成视频' },
  { value: 'ai-audio', label: '生成音频' },
];

const PROMPT_ROLE_BADGES = {
  positive: { label: '正面', className: 'ui-badge--success', hint: '根据工作流连线识别：用于正面条件' },
  negative: { label: '负面', className: 'ui-badge--danger', hint: '根据工作流连线识别：用于负面条件；请核对默认提示词选择' },
  mixed: { label: '正负共用', className: 'ui-badge--warning', hint: '根据工作流连线识别：同一文本同时用于正面和负面条件' },
  unknown: { label: '未判定', className: 'ui-badge--outline', hint: '缺少完整连线或经过未支持的节点，无法可靠判定；旧云工作流可重新读取完整 API 定义后保存' },
};

/** 浏览器文件选择器：选取 .json 文件（解析与校验交给统一入口） */
function pickJsonFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      document.body.removeChild(input);
      resolve(input.files?.[0] ?? null);
    });
    input.addEventListener('cancel', () => {
      document.body.removeChild(input);
      resolve(null);
    });
    input.click();
  });
}

/** 已导入列表的分类筛选项 */
const LIST_FILTERS: { value: WorkflowCategory | 'all'; label: string }[] = [
  { value: 'all', label: '全部' },
  ...CATEGORIES,
];

/** 分类值 → wf-cat-chip 节点主题色 modifier（选中态会改用对应节点色） */
const CATEGORY_CHIP_MODIFIER: Record<string, string> = {
  'ai-text': 'text',
  'ai-image': 'image',
  'ai-video': 'video',
  'ai-audio': 'audio',
};
function categoryChipModifier(value: string): string {
  const mod = CATEGORY_CHIP_MODIFIER[value];
  return mod ? ` wf-cat-chip--${mod}` : '';
}

/** 输入/输出节点类型 → 显示图标 */
const IONODE_ICONS: Record<WorkflowIONodeType, string> = {
  prompt: '📝',
  image: '🖼️',
  video: '🎬',
  audio: '🎵',
};

const MEDIA_NODE_ICONS = { image: ImageIcon, video: Video, audio: Music2 };

/** 输入/输出节点类型 → 中文名，用于默认节点提示 */
const IONODE_LABELS: Record<WorkflowIONodeType, string> = {
  prompt: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
};

/* ============================================
   Framer-motion animation variants
   ============================================ */

const itemVariants = {
  hidden: { opacity: 0, y: 6 },
  visible: (i: number) => ({
    opacity: 1,
    y: 0,
    transition: { delay: i * 0.04, duration: 0.2, ease: [0.16, 1, 0.3, 1] as const },
  }),
};

function WorkflowCardName({ name, fileName, onRename }: {
  name: string;
  fileName: string;
  onRename?: (name: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const nextName = draft?.trim();

  const closeEditor = () => {
    setDraft(undefined);
    setSaveFailed(false);
    requestAnimationFrame(() => renameButtonRef.current?.focus());
  };

  const saveName = async () => {
    if (saving || !nextName || !onRename) return;
    if (nextName === name) {
      closeEditor();
      return;
    }
    setSaving(true);
    setSaveFailed(false);
    try {
      await onRename(nextName);
      closeEditor();
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="wf-item-info">
      {draft === undefined ? (
        <div className="flex min-w-0 items-center gap-1">
          <span className="wf-item-name min-w-0" title={name}>{name}</span>
          {onRename && (
            <button
              ref={renameButtonRef}
              type="button"
              className="ui-btn ui-btn--sm ui-btn--ghost shrink-0"
              aria-label={t('重命名工作流「{name}」', { name })}
              onClick={() => setDraft(name)}
            >
              {t('重命名')}
            </button>
          )}
        </div>
      ) : (
        <form
          className="flex min-w-0 flex-wrap items-center gap-1"
          aria-busy={saving}
          onSubmit={(event) => { event.preventDefault(); void saveName(); }}
          onKeyDown={(event) => {
            const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
            if (event.key === 'Enter' && composing) event.preventDefault();
            if (event.key === 'Escape') {
              event.stopPropagation();
              if (!composing && !saving) {
                event.preventDefault();
                closeEditor();
              }
            }
          }}
        >
          <input
            autoFocus
            className="ui-input ui-input--sm flex-1 basis-28"
            aria-label={t('工作流名称')}
            value={draft}
            maxLength={120}
            readOnly={saving}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex shrink-0 gap-1">
            <button type="submit" className="ui-btn ui-btn--sm ui-btn--primary" disabled={saving || !nextName}>{t('保存')}</button>
            <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={saving} onClick={closeEditor}>{t('取消')}</button>
          </div>
        </form>
      )}
      <span className="wf-item-meta wf-item-file" title={fileName}>{fileName}</span>
      {saveFailed && <p role="alert" className="ui-error mt-1">{t('保存工作流失败，请重试')}</p>}
    </div>
  );
}

export default function WorkflowPanel() {
  useT();
  const {
    workflows,
    workflowPanelOpen,
    setWorkflowPanelOpen,
    importSource,
    setImportSource,
    addWorkflow,
    deleteWorkflow,
    updateWorkflow,
    toggleWorkflowDefaultNode,
    resetBuiltIns,
    comfyServers,
    showToast,
  } = useAppStore(
    useShallow((s) => ({
      workflows: s.workflows,
      workflowPanelOpen: s.workflowPanelOpen,
      setWorkflowPanelOpen: s.setWorkflowPanelOpen,
      importSource: s.workflowPanelSource,
      setImportSource: s.setWorkflowPanelSource,
      addWorkflow: s.addWorkflow,
      deleteWorkflow: s.deleteWorkflow,
      updateWorkflow: s.updateWorkflow,
      toggleWorkflowDefaultNode: s.toggleWorkflowDefaultNode,
      resetBuiltIns: s.resetBuiltInWorkflows,
      comfyServers: s.config.comfyServers,
      showToast: s.showToast,
    })),
  );

  const [name, setName] = useState('');
  const [editingCloud, setEditingCloud] = useState<WorkflowDefinition>();
  const [editorOpen, setEditorOpen] = useState<{ workflowId: string; phase: 'checking' | 'opening' | 'ready' | 'error'; detail: string }>();
  const editorOpeningRef = useRef(false);
  const [category, setCategory] = useState<WorkflowCategory>('ai-text');
  const [fileName, setFileName] = useState('');
  const [fileContent, setFileContent] = useState('');
  const [ioNodes, setIoNodes] = useState<WorkflowIONode[]>([]);
  const [listFilter, setListFilter] = useState<WorkflowCategory | 'all'>('all');
  // 列表里节点徽章默认收起，展开的条目 id 记在这里
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [uploadError, setUploadError] = useState('');
  const [uploadSuccess, setUploadSuccess] = useState('');
  const [dragOver, setDragOver] = useState(false);
  // 重置会覆盖改过的内置工作流，点两下才执行
  const [resetArmed, setResetArmed] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);

  // Close on Escape
  useEffect(() => {
    if (!workflowPanelOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setWorkflowPanelOpen(false);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [workflowPanelOpen, setWorkflowPanelOpen]);

  // Reset form
  const resetForm = useCallback(() => {
    setName('');
    setFileName('');
    setFileContent('');
    setIoNodes([]);
    setUploadError('');
    setUploadSuccess('');
  }, []);

  // Close and reset
  const handleClose = useCallback(() => {
    setWorkflowPanelOpen(false);
    setTimeout(resetForm, 200);
  }, [setWorkflowPanelOpen, resetForm]);

  // 点击选择与拖放共用的读取入口
  const acceptFile = useCallback(async (file: Pick<File, 'name' | 'text'>, isCurrent: () => boolean = () => true) => {
    setUploadError('');
    setUploadSuccess('');
    if (!/\.json$/i.test(file.name)) {
      setUploadError(t('请选择 ComfyUI 导出的 .json 文件'));
      return;
    }
    try {
      const content = await file.text();
      if (!isCurrent()) return;
      // Validate it's likely a ComfyUI workflow
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== 'object') {
        setUploadError(t('不是有效的 JSON 文件'));
        return;
      }
      setFileName(file.name);
      setFileContent(content);
      // Extract IO nodes
      setIoNodes(extractComfyUIIONodes(content));
      // Auto-fill name from filename
      setName((current) => current || file.name.replace(/\.json$/i, ''));
    } catch {
      if (!isCurrent()) return;
      setUploadError(t('JSON 解析失败，请检查文件格式'));
    }
  }, []);

  const handlePickFile = useCallback(async () => {
    const file = await pickJsonFile();
    if (file) await acceptFile(file);
  }, [acceptFile]);

  const handleDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void acceptFile(file);
  }, [acceptFile]);

  // 桌面文件拖放由 Tauri 接管，不会触发上面的 HTML5 onDrop。
  // 画布按 workflowPanelOpen 跳过原生拖放，本面板只接收导入区内的文件。
  useEffect(() => {
    if (!workflowPanelOpen || importSource !== 'comfyui' || !('__TAURI_INTERNALS__' in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      if (cancelled) return;
      const release = await getCurrentWebview().onDragDropEvent(async ({ payload }) => {
        if (cancelled) return;
        if (payload.type === 'leave') {
          setDragOver(false);
          return;
        }
        const rect = dropZoneRef.current?.getBoundingClientRect();
        const { x, y } = nativeDropClientPosition(payload.position);
        const inside = !!rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
        setDragOver(inside && payload.type !== 'drop');
        if (payload.type !== 'drop' || !inside) return;
        const path = payload.paths[0];
        if (!path) return;
        let readFailed = false;
        await acceptFile({
          name: path.split(/[/\\]/).pop() || '',
          text: async () => {
            try {
              return new TextDecoder('utf-8').decode(await readBinaryFile(path));
            } catch {
              if (!cancelled) setUploadError(t('工作流文件读取失败，请重新拖入或点击选择文件'));
              readFailed = true;
              return '';
            }
          },
        }, () => !cancelled && !readFailed);
      });
      if (cancelled) release();
      else unlisten = release;
    })().catch(() => {
      if (!cancelled) setUploadError(t('拖放接收不可用，请点击选择工作流文件'));
    });
    return () => {
      cancelled = true;
      unlisten?.();
      setDragOver(false);
    };
  }, [workflowPanelOpen, importSource, acceptFile]);

  // 清掉已选文件，名称与分类留着，方便换个文件继续
  const handleClearFile = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    setFileName('');
    setFileContent('');
    setIoNodes([]);
    setUploadError('');
  }, []);

  // Submit
  const handleSubmit = useCallback(async () => {
    if (!fileContent) {
      setUploadError(t('请先选择一个工作流文件'));
      return;
    }
    if (!name.trim()) {
      setUploadError(t('请输入工作流名称'));
      return;
    }

    const workflow: WorkflowDefinition = {
      id: `wf-${generateId()}`,
      name: name.trim(),
      category,
      fileName,
      fileContent,
      ioNodes,
      createdAt: Date.now(),
    };

    try {
      await addWorkflow(workflow);
      resetForm();
      setUploadSuccess(t('“{name}”已添加', { name: workflow.name }));
      setTimeout(() => setUploadSuccess(''), 2500);
    } catch {
      setUploadError(t('保存工作流失败，请重试'));
    }
  }, [fileContent, name, category, fileName, ioNodes, addWorkflow, resetForm]);

  // Delete workflow
  const handleDelete = useCallback(
    (id: string, e: React.MouseEvent) => {
      e.stopPropagation();
      void deleteWorkflow(id).catch(() => showToast(t('删除工作流失败，请重试'), 'error'));
    },
    [deleteWorkflow, showToast]
  );

  // 默认 IO 节点：用户没 @ 该类型节点时，提示词框里的同类内容自动注入这里
  const handleToggleDefaultNode = useCallback(
    (workflow: WorkflowDefinition, ioNode: WorkflowIONode) => {
      toggleWorkflowDefaultNode(workflow.id, { nodeId: ioNode.nodeId, type: ioNode.type })
        .then((enabled) => showToast(
          enabled
            ? t('“{name}”已设为默认{type}节点', { name: ioNode.title, type: t(IONODE_LABELS[ioNode.type]) })
            : t('已取消默认{type}节点', { type: t(IONODE_LABELS[ioNode.type]) }),
          'success',
        ))
        .catch(() => showToast(t('保存默认节点失败'), 'error'));
    },
    [toggleWorkflowDefaultNode, showToast],
  );

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleEdit = useCallback(async (workflow: WorkflowDefinition, event: React.MouseEvent) => {
    event.stopPropagation();
    if (workflow.adapterType === 'workflow-api') {
      useAppStore.getState().setWorkflowPanelOpen(false);
      useAppStore.getState().setSettingsOpen(true, 'api');
      useAppStore.getState().setPendingApiKeyConnectionId(workflow.workflowApi?.connectionId ?? null);
      useAppStore.getState().showToast(t('在工作流 API 连接中编辑路径、参数与输出类型')); return;
    }
    if (workflow.adapterType === 'runninghub' && workflow.runninghub) {
      setImportSource(workflow.runninghub.kind); setEditingCloud(workflow); return;
    }
    if (editorOpeningRef.current) return;
    editorOpeningRef.current = true;
    setEditorOpen({ workflowId: workflow.id, phase: 'checking', detail: t('正在检查工作流…') });
    try {
      const result = await openComfyUIWorkflowEditor(
        comfyBaseUrlFor(workflow.id) || DEFAULT_COMFY_URL,
        workflow,
        (phase) => setEditorOpen({ workflowId: workflow.id, phase, detail: phase === 'checking' ? t('正在检查工作流…') : t('正在载入 ComfyUI 画布，请稍候…') }),
      );
      const missing = result.missingNodeClasses;
      setEditorOpen({ workflowId: workflow.id, phase: 'ready', detail: t('{detail} · {count} 个画布节点', { detail: result.detail, count: result.nodeCount }) + (missing.length ? t('；缺少节点：{nodes}', { nodes: missing.join(', ') }) : '') });
      // 缺节点不拦，ComfyUI 会把缺的节点标红；这里只提醒一句缺了什么
      if (missing.length > 0) {
        showToast(t('已打开，但 ComfyUI 缺少这些节点：{nodes}', { nodes: missing.join(', ') }), 'error');
      }
      // 面板保持打开：ComfyUI 那边保存回来后这里会实时刷新，方便接着改默认节点
    } catch (error) {
      const message = typeof error === 'string'
        ? error
        : error instanceof Error ? error.message : t('无法在 ComfyUI 中打开工作流');
      showToast(message, 'error');
      setEditorOpen({ workflowId: workflow.id, phase: 'error', detail: message });
    } finally {
      editorOpeningRef.current = false;
    }
  }, [showToast, setImportSource]);

  const handleResetBuiltIns = useCallback(() => {
    if (!resetArmed) {
      setResetArmed(true);
      setTimeout(() => setResetArmed(false), 4000);
      return;
    }
    setResetArmed(false);
    resetBuiltIns()
      .then((count) => showToast(t('已恢复 {count} 个内置工作流', { count }), 'success'))
      .catch(() => showToast(t('恢复内置工作流失败'), 'error'));
  }, [resetArmed, resetBuiltIns, showToast]);

  // 来源与输出分类共同过滤，不把其他执行平台混入当前来源。
  const sourceWorkflows = workflows.filter((workflow) => importSource === 'comfyui'
    ? !workflow.adapterType || workflow.adapterType === 'comfyui'
    : workflow.adapterType === 'runninghub' && workflow.runninghub?.kind === importSource);
  // 删除后只撤销编辑目标；保留下方草稿 key，避免清空尚未保存的名称和参数。
  const cloudEditTarget = sourceWorkflows.find((workflow) => workflow.id === editingCloud?.id);
  const workflowsByCategory = CATEGORIES
    .filter((cat) => listFilter === 'all' || cat.value === listFilter)
    .map((cat) => ({
      ...cat,
      items: sourceWorkflows.filter((w) => w.category === cat.value),
    }))
    .filter((g) => g.items.length > 0);

  return (
    <AnimatePresence>
      {workflowPanelOpen && (
        <>
          {/* Backdrop */}
          <motion.div
            data-tauri-drag-region
            className="wf-panel-backdrop"
            variants={managerBackdropVariants}
            initial="hidden"
            animate="visible"
            exit="hidden"
            transition={{ duration: 0.2 }}
          />

          {/* Centering wrapper */}
          <div className="wf-panel-wrapper">
            <motion.div
              ref={panelRef}
              className="wf-panel"
              variants={managerPanelVariants}
              initial="hidden"
              animate="visible"
              exit="exit"
              onClick={(e) => e.stopPropagation()}
            >
        {/* 左卡片：上传与添加 */}
        <div className="wf-panel-card wf-panel-import">
          <span className="wf-section-title">{t("导入工作流")}</span>
          <label className="mt-3 flex flex-col gap-1 text-xs">{t("来源")}<Select fixedMenu className="min-w-0 w-full" value={importSource} onChange={(selectedOptionValue) => { setImportSource(selectedOptionValue as typeof importSource); setEditingCloud(undefined); setListFilter('all'); }}>
            <option value="comfyui">{t("ComfyUI 工作流")}</option><option value="workflow">{t("RunningHub 云工作流")}</option><option value="app">{t("RunningHub AI 应用")}</option>
          </Select></label>
          <div className="wf-section-rule" />
          {importSource !== 'comfyui' ? <RunningHubWorkflowImport key={`${importSource}:${editingCloud?.id ?? 'new'}`} kind={importSource} editing={cloudEditTarget} onSaved={() => { setEditingCloud(undefined); showToast('已保存云工作流', 'success'); }} /> : <>
          {/* Name */}
          <div className="wf-field">
            <label className="wf-label">{t("工作流名称")}</label>
            <input
              type="text"
              className="wf-input"
              placeholder={t("为你的工作流命名")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          {/* Category */}
          <div className="wf-field">
            <label className="wf-label">{t("分类")}</label>
            <div className="wf-category-row">
              {CATEGORIES.map((cat) => (
                <motion.button
                  key={cat.value}
                  type="button"
                  className={`wf-cat-chip${categoryChipModifier(cat.value)} ${category === cat.value ? 'active' : ''}`}
                  onClick={() => setCategory(cat.value)}
                  whileHover={{ scale: 1.04 }}
                  whileTap={{ scale: 0.96 }}
                >
                  {t(cat.label)}
                </motion.button>
              ))}
            </div>
          </div>

          {/* File picker */}
          <div className="wf-field">
            <label className="wf-label">{t("工作流文件")}</label>
            <motion.div
              ref={dropZoneRef}
              className={`ui-dropzone${dragOver ? ' is-dragover' : ''}`}
              role="button"
              tabIndex={0}
              onClick={handlePickFile}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  void handlePickFile();
                }
              }}
              onDragEnter={(e) => { e.preventDefault(); e.stopPropagation(); setDragOver(true); }}
              onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragOver(true); }}
              onDragLeave={(e) => { e.stopPropagation(); setDragOver(false); }}
              onDrop={handleDrop}
              whileTap={{ scale: 0.995 }}
            >
              <span className="ui-dropzone__title">{t("把工作流文件拖到这里")}</span>
              <span className="ui-dropzone__icon" aria-hidden="true">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              </span>
              <span className="ui-dropzone__hint">
                {t("支持 ComfyUI 导出的 .json 工作流文件，点击这里也可以选择。")}
              </span>
            </motion.div>
            {fileContent && (
              <div className="wf-file-card">
                <span className="wf-file-card-icon" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <polyline points="14 2 14 8 20 8" />
                    <line x1="16" y1="13" x2="8" y2="13" />
                    <line x1="16" y1="17" x2="8" y2="17" />
                  </svg>
                </span>
                <span className="wf-file-card-info">
                  <span className="wf-file-card-name" title={fileName}>{fileName}</span>
                  <span className="wf-file-card-meta">
                    JSON · {Math.max(1, Math.round(fileContent.length / 1024))} KB · {t('{count} 个输入输出节点', { count: ioNodes.length })}
                  </span>
                </span>
                <button
                  type="button"
                  className="wf-file-card-clear"
                  aria-label={t("移除已选文件")}
                  onClick={handleClearFile}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            )}
            {/* IO nodes preview */}
            <AnimatePresence>
              {ioNodes.length > 0 && (
                <motion.div
                  className="wf-ionodes-preview"
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2 }}
                >
                  {ioNodes.map((n, i) => (
                    <span key={i} className={`wf-ionode-badge wf-ionode-${n.type}`}>
                      {IONODE_ICONS[n.type]} {n.title}
                      <code>#{n.nodeId}</code>
                    </span>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Actions & messages */}
          <div className="wf-actions-row">
            <motion.button
              type="button"
              className="wf-btn wf-btn-ghost"
              onClick={resetForm}
              disabled={!fileContent && !name}
              whileHover={fileContent || name ? { scale: 1.03 } : {}}
              whileTap={fileContent || name ? { scale: 0.97 } : {}}
            >
              {t("取消")}
            </motion.button>
            <motion.button
              type="button"
              className="wf-btn wf-btn-primary"
              onClick={() => void handleSubmit()}
              disabled={!fileContent}
              whileHover={fileContent ? { scale: 1.03 } : {}}
              whileTap={fileContent ? { scale: 0.97 } : {}}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              {t("添加工作流")}
            </motion.button>
            <AnimatePresence>
              {uploadError && (
                <motion.span
                  className="wf-msg wf-msg-error"
                  initial={{ opacity: 0, x: -8 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -8 }}
                >
                  {uploadError}
                </motion.span>
              )}
              {uploadSuccess && (
                <motion.span
                  className="wf-msg wf-msg-success"
                  initial={{ opacity: 0, x: -8 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -8 }}
                >
                  {uploadSuccess}
                </motion.span>
              )}
            </AnimatePresence>
          </div>
          </>}
        </div>

        {/* 右卡片：已导入工作流管理 */}
        <div className="wf-panel-card wf-panel-list">
          <div className="wf-list-titlebar">
            <h2 className="wf-panel-title">{t("工作流管理")}</h2>
            <motion.button
              type="button"
              className={`wf-reset-btn${resetArmed ? ' is-armed' : ''}`}
              onClick={handleResetBuiltIns}
              data-tooltip={t("把随包发布的内置工作流恢复回来（删掉的补回，改过的覆盖）")}
              data-tooltip-pos="bottom"
              whileHover={{ scale: 1.03 }}
              whileTap={{ scale: 0.97 }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <polyline points="1 4 1 10 7 10" />
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
              </svg>
              {resetArmed ? t('再点一次确认') : t('重置内置工作流')}
            </motion.button>
            <PopupCloseButton onClick={handleClose} />
          </div>
          <div className="wf-list-header">
            <span className="wf-section-title">
              {t("已导入工作流")}
              <span className="wf-count">{sourceWorkflows.length}</span>
            </span>
            <div className="wf-filter-row">
              {LIST_FILTERS.map((cat) => (
                <button
                  key={cat.value}
                  type="button"
                  className={`wf-cat-chip wf-filter-chip${categoryChipModifier(cat.value)} ${listFilter === cat.value ? 'active' : ''}`}
                  onClick={() => setListFilter(cat.value)}
                >
                  {t(cat.label)}
                </button>
              ))}
            </div>
          </div>
          <div className="wf-section-rule" />

          {/* 顶栏与筛选固定，只有提示与列表滚动 */}
          <div className="wf-list-scroll">
          {importSource === 'comfyui' && <p className="wf-hint" role="note">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <span>
              {t('未设置默认节点时，ComfyUI 调用需要在提示词中 @对应节点，提示词或参考图才会写入对应输入。展开下方工作流卡片，点击节点徽章设为该类型默认节点（★），未显式 @ 的内容即可自动注入。')}
            </span>
          </p>}
          {importSource !== 'comfyui' && <p className="wf-hint" role="note">{t('展开输入节点，点击徽章设置默认节点（★）；也可在提示词中 @ 指定输入。旧工作流保留原映射，设置默认节点后启用节点绑定。')}</p>}

          <AnimatePresence mode="popLayout">
            {sourceWorkflows.length > 0 && workflowsByCategory.length === 0 ? (
              <motion.div
                key="filtered-empty"
                className="wf-empty"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
              >
                <span>{t("该分类下暂无工作流")}</span>
              </motion.div>
            ) : sourceWorkflows.length === 0 ? (
              <motion.div
                key="empty"
                className="wf-empty"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3 }}
              >
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.4">
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  <line x1="3" y1="9" x2="21" y2="9" />
                  <line x1="9" y1="21" x2="9" y2="9" />
                </svg>
                <span>{importSource === 'comfyui' ? t('暂无 ComfyUI 工作流，请从左侧导入文件') : importSource === 'workflow' ? t('暂无 RunningHub 云工作流，请从左侧导入定义') : t('暂无 RunningHub AI 应用，请从左侧导入定义')}</span>
              </motion.div>
            ) : (
              <motion.div key="list" className="wf-list">
                {workflowsByCategory.map((group, gi) => (
                  <motion.div
                    key={group.value}
                    className="wf-group"
                    variants={itemVariants}
                    initial="hidden"
                    animate="visible"
                    custom={gi}
                  >
                    <div className="wf-group-header">
                      <span className="wf-cat-dot" data-cat={group.value} />
                      <span className="wf-group-label">{t(group.label)}</span>
                      <span className="wf-group-count">{group.items.length}</span>
                    </div>
                    {group.items.map((wf) => {
                      const inputs = workflowInputNodes(wf);
                      const nodeCount = inputs.length;
                      const defaultCount = inputs.filter(
                        (n) => wf.defaultNodes?.[n.type] === n.nodeId,
                      ).length ?? 0;
                      const expanded = expandedIds.has(wf.id);
                      const promptRoles = expanded && inputs.some((node) => node.type === 'prompt') ? workflowPromptRoles(wf) : undefined;
                      return (
                      <motion.div
                        key={wf.id}
                        className={`wf-item${expanded ? ' is-expanded' : ''}`}
                        layout
                        variants={itemVariants}
                      >
                        <div className="wf-item-row">
                          <WorkflowCardName
                            name={wf.name}
                            fileName={wf.fileName}
                            onRename={importSource === 'comfyui'
                              ? (name) => updateWorkflow(wf.id, { name, updatedAt: Date.now() })
                              : undefined}
                          />
                          <div className="flex shrink-0 items-center gap-1">
                            <span className="wf-item-date">
                              {new Date(wf.createdAt).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })}
                            </span>
                            <button
                              type="button"
                              className="ui-icon-btn ui-icon-btn--sm ui-icon-btn--ghost disabled:cursor-wait"
                              onClick={(event) => void handleEdit(wf, event)}
                              disabled={wf.adapterType !== 'runninghub' && (editorOpen?.phase === 'checking' || editorOpen?.phase === 'opening')}
                              aria-label={t('编辑工作流：{name}', { name: wf.name })}
                              aria-busy={editorOpen?.workflowId === wf.id && (editorOpen.phase === 'checking' || editorOpen.phase === 'opening')}
                              data-tooltip={wf.adapterType === 'workflow-api' ? t('编辑工作流 API 连接') : wf.adapterType === 'runninghub' ? t('编辑云工作流参数') : t('在 ComfyUI 中编辑')}
                              data-tooltip-pos="left"
                            >
                              {editorOpen?.workflowId === wf.id && (editorOpen.phase === 'checking' || editorOpen.phase === 'opening') ? <span className="ui-spinner" aria-hidden="true" /> : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M12 20h9" />
                                <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                              </svg>}
                            </button>
                            <button
                              type="button"
                              className="ui-icon-btn ui-icon-btn--sm ui-icon-btn--ghost ui-icon-btn--danger"
                              onClick={(e) => handleDelete(wf.id, e)}
                              aria-label={t("删除工作流")}
                              data-tooltip={t("删除工作流")}
                              data-tooltip-pos="left"
                            >
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <polyline points="3 6 5 6 21 6" />
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                              </svg>
                            </button>
                          </div>
                        </div>{/* /wf-item-row */}

                        <div className="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                            {/* 从 ComfyUI 存回来的分类是猜的，猜错了在这里改 */}
                            <Select
                              size="sm"
                              className="max-w-full"
                              value={wf.category}
                              title={t("修改分类")}
                              aria-label={t("修改分类")}
                              options={CATEGORIES.filter((cat) => wf.adapterType === 'workflow-api' ? cat.value === wf.category : wf.adapterType !== 'runninghub' || cat.value !== 'ai-text').map((cat) => ({ value: cat.value, label: t(cat.label) }))}
                              onChange={(value) => {
                                updateWorkflow(wf.id, { category: value as WorkflowCategory })
                                  .catch(() => showToast('修改分类失败', 'error'));
                              }}
                            />
                            {/* 只有配了多台服务端才需要选：单台时这一栏是纯噪音 */}
                            {!['runninghub', 'workflow-api'].includes(wf.adapterType ?? '') && (comfyServers?.length ?? 0) > 0 && (
                              <Select
                                size="sm"
                                className="max-w-full"
                                value={wf.serverId ?? ''}
                                title={t("选择执行这个工作流的 ComfyUI 服务端")}
                                aria-label={t("选择执行这个工作流的 ComfyUI 服务端")}
                                options={[
                                  { value: '', label: t('默认服务端') },
                                  ...(comfyServers ?? []).map((server) => ({
                                    value: server.id,
                                    label: server.name || server.url,
                                  })),
                                ]}
                                onChange={(value) => {
                                  updateWorkflow(wf.id, { serverId: value || undefined })
                                    .catch(() => showToast('绑定服务端失败', 'error'));
                                }}
                              />
                            )}
                          </div>
                          {nodeCount > 0 && (
                            <button
                              type="button"
                              className="ui-btn ui-btn--sm ui-btn--ghost ml-auto shrink-0"
                              onClick={() => handleToggleExpand(wf.id)}
                              data-tooltip={expanded ? t('收起输入输出节点') : t('展开输入输出节点')}
                              data-tooltip-pos="left"
                              aria-label={expanded ? t('收起输入输出节点') : t('展开输入输出节点')}
                              aria-expanded={expanded}
                            >
                              <svg className="wf-item-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                                <polyline points="9 18 15 12 9 6" />
                              </svg>
                              <span>{t('{count} 个节点', { count: nodeCount })}</span>
                              {defaultCount > 0 && <span className="wf-item-star">★{defaultCount}</span>}
                            </button>
                          )}
                        </div>

                        {wf.adapterType !== 'runninghub' && editorOpen?.workflowId === wf.id && (
                          <div className={`ui-alert mt-2 flex-wrap ${editorOpen.phase === 'error' ? 'ui-alert--danger' : 'ui-alert--info'}`} role={editorOpen.phase === 'error' ? 'alert' : 'status'}>
                            <span className="min-w-0 flex-1 break-words text-xs">{editorOpen.detail}</span>
                            {editorOpen.phase === 'error' && <button type="button" className="ui-btn ui-btn--sm" onClick={(event) => void handleEdit(wf, event)}>{t("重试打开")}</button>}
                          </div>
                        )}

                        <AnimatePresence initial={false}>
                          {expanded && nodeCount > 0 && (
                            <motion.div
                              key="ionodes"
                              className="wf-item-ionodes-wrap"
                              initial={{ height: 0, opacity: 0 }}
                              animate={{ height: 'auto', opacity: 1 }}
                              exit={{ height: 0, opacity: 0 }}
                              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                            >
                              <div className="wf-item-ionodes">
                                {inputs.map((n, i) => {
                                  const isDefault = wf.defaultNodes?.[n.type] === n.nodeId;
                                  const promptRole = n.type === 'prompt' ? promptRoles?.get(n.nodeId) ?? 'unknown' : undefined;
                                  const roleBadge = promptRole ? PROMPT_ROLE_BADGES[promptRole] : undefined;
                                  const MediaIcon = n.type === 'prompt' ? null : MEDIA_NODE_ICONS[n.type];
                                  return (
                                    <button
                                      key={i}
                                      type="button"
                                      className={`wf-ionode-badge wf-ionode-${n.type}${isDefault ? ' is-default' : ''}`}
                                      aria-pressed={isDefault}
                                      onClick={() => handleToggleDefaultNode(wf, n)}
                                      title={isDefault
                                        ? t('已是默认{type}节点，点击取消', { type: t(IONODE_LABELS[n.type]) })
                                        : t('设为默认{type}节点：提示词框里的{type}内容在没 @ 时自动注入这里', { type: t(IONODE_LABELS[n.type]) })}
                                    >
                                      {roleBadge && (
                                        <span className={`ui-badge ${roleBadge.className}`} title={t(roleBadge.hint)}>
                                          <i className="ui-badge__dot" aria-hidden="true" />
                                          <span>{t(roleBadge.label)}</span>
                                        </span>
                                      )}
                                      {MediaIcon && <MediaIcon className="wf-ionode-icon" size={13} aria-hidden="true" />}
                                      <span className="wf-ionode-title" title={n.title}>{n.title}</span>
                                      <code title={`#${n.nodeId}`}>#{n.nodeId}</code>
                                      <Star className="wf-ionode-star" size={12} strokeWidth={1.75} fill={isDefault ? 'currentColor' : 'none'} aria-hidden="true" />
                                    </button>
                                  );
                                })}
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </motion.div>
                      );
                    })}
                  </motion.div>
                ))}
              </motion.div>
            )}
          </AnimatePresence>
          </div>{/* /wf-list-scroll */}
        </div>
      </motion.div>
      </div>{/* /wf-panel-wrapper */}
    </>
      )}
    </AnimatePresence>
  );
}
