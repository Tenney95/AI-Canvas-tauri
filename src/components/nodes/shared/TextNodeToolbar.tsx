/**
 * TextNodeToolbar 文本节点浮动工具栏 + 编辑态支持
 */
import { useT } from '../../../i18n';
import { memo, useState, useCallback } from 'react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../../types';
import AnimatedButton from '../../shared/AnimatedButton';
import NodeToolbarLayout, { type RenderedToolbarButton } from './toolbar/NodeToolbarLayout';
import { useAppStore } from '../../../store/useAppStore';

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
  const canReverse = Boolean(data.output?.trim() || data.prompt?.trim());
  const isButtonVisible = (key: string) => key !== 'reversePrompt' || canReverse;

  const renderActionButton = ({ key, label, icon, isPreset, onClick }: RenderedToolbarButton) => {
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
