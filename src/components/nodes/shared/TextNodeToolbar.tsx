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
import { derivedNodePlacement, generateId } from '../../../store/store.utils';
import { executeGenerationWithImagePromptChoice } from '../../../services/imagePromptOverflowService';
import { getPreferredNodeModel } from '../../../services/modelPreferenceService';
import { fillTemplate, STORYBOARD_GRIDS } from './slashCommands';
import { resolveEffectiveModel } from './toolbar/presetAction';

function StoryboardGridButton({ nodeId, label, icon, disabled }: {
  nodeId: string; label: string; icon: string; disabled: boolean;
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

  const generateGrid = (grid: (typeof STORYBOARD_GRIDS)[number]) => {
    setOpen(false);
    const state = useAppStore.getState();
    const source = state.nodes.find((node) => node.id === nodeId);
    if (!source) return;
    const sourceLabel = (source.data.label || source.id).replace(/[{}\r\n]/g, ' ');
    // 正文通过引用实时读取；只有提示词的节点则直接拿提示词编排分镜。
    const story = source.data.output?.trim() ? `@{${source.id}:${sourceLabel}}` : source.data.prompt?.trim();
    if (!story) return;
    const id = `node-${generateId()}`;
    const model = getPreferredNodeModel('ai-image', state) ?? resolveEffectiveModel('ai-image');
    state.addNodeWithEdge({
      id,
      type: 'ai-image',
      ...derivedNodePlacement(source, 60),
      data: {
        type: 'ai-image',
        role: 'generator',
        status: 'idle',
        label: `${t(grid.storyMode)} · ${t(grid.title)}`,
        prompt: fillTemplate(`分镜类型：${grid.storyMode}。\n${grid.promptTemplate}`, story),
        ...model,
      },
    }, { id: generateId(), source: nodeId, target: id, sourceHandle: 'right', targetHandle: 'left' });
    if (model) void executeGenerationWithImagePromptChoice(id);
    else state.openNodeDialog(id);
  };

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
              disabled={disabled} onClick={() => generateGrid(grid)}>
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
      return <StoryboardGridButton key={key} nodeId={nodeId} label={label} icon={icon} disabled={!hasText} />;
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
    <NodeToolbarLayout
      nodeId={nodeId}
      nodeType="ai-text"
      actions={actionMap}
      renderButton={renderActionButton}
      isButtonVisible={isButtonVisible}
    />
  );
}

export default memo(TextNodeToolbar);
