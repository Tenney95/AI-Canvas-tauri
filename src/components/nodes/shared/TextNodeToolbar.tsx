/**
 * TextNodeToolbar 文本节点浮动工具栏 + 编辑态支持
 */
import { useT } from '../../../i18n';
import { memo, useState, useCallback, useLayoutEffect, useRef } from 'react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../../types';
import AnimatedButton from '../../shared/AnimatedButton';
import NodeToolbarLayout, { type RenderedToolbarButton } from './toolbar/NodeToolbarLayout';
import { useAppStore } from '../../../store/useAppStore';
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
  onCopy: (text: string) => void;
  onClearEmptyLines: () => void;
  onShowPrompt: () => void;
  onFullscreen: () => void;
}

function TextNodeToolbar({ nodeId, data, onCopy, onClearEmptyLines, onShowPrompt, onFullscreen }: TextNodeToolbarProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const projectId = useAppStore((state) => state.currentProjectId);
  const [gridRequest, setGridRequest] = useState<{ grid: StoryboardGrid; projectId: string | null } | null>(null);
  if (gridRequest && gridRequest.projectId !== projectId) setGridRequest(null);

  const handleCopy = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!data.output) return;
      onCopy(data.output);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    },
    [data.output, onCopy],
  );

  const handleClearEmptyLines = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!data.output) return;
      onClearEmptyLines();
    },
    [data.output, onClearEmptyLines],
  );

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
    showPrompt: (e) => { e.stopPropagation(); onShowPrompt(); },
    reversePrompt: handleReversePrompt,
    fullscreen: (e) => { e.stopPropagation(); onFullscreen(); },
  };
  const hasText = Boolean(data.output?.trim() || data.prompt?.trim());
  const isButtonVisible = (key: string) => {
    if (key === 'storyboardGrid') return data.type === 'ai-text' || data.type === 'source-text';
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
