/**
 * TextNodeToolbar 文本节点浮动工具栏 + 编辑态支持
 */
import { useT } from '../../../i18n';
import { memo, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../../types';
import AnimatedButton from '../../shared/AnimatedButton';
import NodeToolbarLayout, { type RenderedToolbarButton } from './toolbar/NodeToolbarLayout';
import { useAppStore } from '../../../store/useAppStore';
import { copyText } from '../../../services/clipboardService';
import { getGenerationNodeType } from '../../../utils/nodeGeneration';
import { STORYBOARD_GRIDS } from './slashCommands';
import StoryboardGridDialog, { type StoryboardGrid } from './StoryboardGridDialog';

function StoryboardGridButton({ label, icon, disabled, onChoose }: {
  label: string; icon: string; disabled: boolean; onChoose: (grid: StoryboardGrid) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return;
    const roomAbove = trigger.current.getBoundingClientRect().top;
    menu.current.classList.toggle('multigrid-menu--below', roomAbove < menu.current.getBoundingClientRect().height + 12);
    const closeOutside = (event: MouseEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside, true);
    return () => document.removeEventListener('mousedown', closeOutside, true);
  }, [open]);

  return (
    <div ref={wrapper} className="multigrid-wrap nodrag"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <AnimatedButton ref={trigger} type="button" className="ftb-btn icon-only rounded-[6px]"
        aria-label={label} data-tooltip={label} aria-expanded={open} disabled={disabled}
        onClick={(event) => { event.stopPropagation(); setOpen((value) => !value); }}
      >
        <Icon icon={icon} width={12} height={12} />
      </AnimatedButton>
      {open && (
        <div ref={menu} role="group" aria-label={label} className="multigrid-menu nodrag"
          onClick={(event) => event.stopPropagation()}>
          {STORYBOARD_GRIDS.map((grid) => (
            <button key={grid.id} type="button" className="multigrid-menu-item" title={t(grid.description)}
              disabled={disabled} onClick={() => {
                setOpen(false);
                trigger.current?.focus?.();
                onChoose(grid);
              }}>
              <Icon icon={grid.icon} width={15} height={15} />
              <span className="whitespace-nowrap">{t(grid.storyMode)}</span>
              <span className="ml-auto whitespace-nowrap text-xs text-canvas-text-muted">{t(grid.title)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface TextNodeToolbarProps {
  nodeId: string;
  data: BaseNodeData;
  onChangeOutput: (value: string) => void;
  onFullscreen: () => void;
}

function TextNodeToolbar({ nodeId, data, onChangeOutput, onFullscreen }: TextNodeToolbarProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const projectId = useAppStore((state) => state.currentProjectId);
  const [gridRequest, setGridRequest] = useState<{ grid: StoryboardGrid; projectId: string | null } | null>(null);
  if (gridRequest && gridRequest.projectId !== projectId) setGridRequest(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!data.output) {
      useAppStore.getState().showToast(t('暂无文本可复制'), 'error');
      return;
    }
    const ok = await copyText(data.output);
    setCopied(ok);
    if (!ok) useAppStore.getState().showToast(t('复制失败，请手动复制'), 'error');
  };

  const handleClearEmptyLines = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!data.output) return;
    const cleaned = data.output.replace(/\n{3,}/g, '\n\n');
    if (cleaned !== data.output) onChangeOutput(cleaned);
  };

  const handleShowPrompt = (event: React.MouseEvent) => {
    event.stopPropagation();
    const rect = event.currentTarget.closest('.react-flow__node')?.getBoundingClientRect();
    useAppStore.getState().openNodeDialog(nodeId, rect ? { x: rect.left + rect.width / 2, y: rect.bottom } : undefined);
  };

  const handleReversePrompt = (event: React.MouseEvent) => {
    event.stopPropagation();
    const store = useAppStore.getState();
    if (store.selectedNodeIds.length !== 1 || store.selectedNodeIds[0] !== nodeId || store.reversePromptRequest) return;
    const source = store.nodes.find((node) => node.id === nodeId);
    const text = source?.data.output?.trim() || source?.data.prompt?.trim();
    if (text) store.setReversePromptRequest({ kind: 'text', sourceNodeId: nodeId, text });
  };

  const actionMap: Record<string, (e: React.MouseEvent) => void> = {
    copy: handleCopy,
    clearEmptyLines: handleClearEmptyLines,
    showPrompt: handleShowPrompt,
    reversePrompt: handleReversePrompt,
    fullscreen: (e) => { e.stopPropagation(); onFullscreen(); },
  };
  const hasText = Boolean(data.output?.trim() || data.prompt?.trim());
  const isButtonVisible = (key: string) => {
    if (key === 'storyboardGrid') return getGenerationNodeType(data.type) === 'ai-text';
    return key !== 'reversePrompt' || hasText;
  };

  const renderActionButton = ({ key, label, icon, isPreset, onClick }: RenderedToolbarButton) => {
    if (key === 'storyboardGrid') {
      return <StoryboardGridButton key={key} label={label} icon={icon} disabled={!hasText}
        onChoose={(grid) => setGridRequest({ grid, projectId })} />;
    }
    if (key === 'copy' && copied) {
      return (
        <AnimatedButton
          key={key}
          className="ftb-btn icon-only act-copy rounded-[6px]"
          data-tooltip={t('已复制')}
          aria-label={t('复制')}
          onClick={onClick}
        >
          <Icon icon="mdi:check" width={12} height={12} />
        </AnimatedButton>
      );
    }

    const tooltip = key === 'reversePrompt' ? t(label) : label;
    return (
      <AnimatedButton
        key={key}
        className={`ftb-btn icon-only${isPreset ? ' act-preset' : ''} rounded-[6px]`}
        data-tooltip={tooltip}
        aria-label={tooltip}
        onClick={onClick}
      >
        <Icon icon={icon} width={12} height={12} />
      </AnimatedButton>
    );
  };

  return (
    <>
      <NodeToolbarLayout
        nodeId={nodeId}
        nodeType="ai-text"
        pluginNodeType={data.type}
        actions={actionMap}
        renderButton={renderActionButton}
        isButtonVisible={isButtonVisible}
      />
      {gridRequest && (
        // Portal 事件仍沿 React 树冒泡，弹窗操作不能触发源节点或画布快捷键。
        <div className="contents" onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}>
          <StoryboardGridDialog nodeId={nodeId} grid={gridRequest.grid} projectId={gridRequest.projectId}
            onClose={() => setGridRequest(null)} />
        </div>
      )}
    </>
  );
}

export default memo(TextNodeToolbar);
