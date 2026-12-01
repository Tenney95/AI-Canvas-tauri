/**
 * PanoramaNodeToolbar 全景图节点浮动工具栏 + 编辑态支持
 */
import { useT } from '../../../i18n';
import { memo, useCallback } from 'react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../../types';
import AnimatedButton from '../../shared/AnimatedButton';
import NodeToolbarLayout, { type RenderedToolbarButton } from './toolbar/NodeToolbarLayout';
import { resolvePresetAction, createPresetNode } from './toolbar/presetAction';
import { executeGenerationWithImagePromptChoice as executeGeneration } from '../../../services/imagePromptOverflowService';
import { useAppStore } from '../../../store/useAppStore';
import type { Node } from '@xyflow/react';

interface PanoramaNodeToolbarProps {
  nodeId: string;
  onUpload?: () => void;
  onToggleMode?: () => void;
  previewMode?: 'image' | '360';
  onScreenshot?: () => void;
  onFullscreen?: () => void;
}

function PanoramaNodeToolbar({ nodeId, onUpload, onToggleMode, previewMode, onScreenshot, onFullscreen }: PanoramaNodeToolbarProps) {
  const t = useT();
  const nodeType = 'ai-panorama';
  const addNodeWithEdge = useAppStore((s) => s.addNodeWithEdge);

  const handlePresetClick = useCallback(
    (key: string) => {
      // 实时从 store 读取，避免闭包过期导致对话框内容/ @引用丢失
      const liveNode = useAppStore.getState().nodes.find((n) => n.id === nodeId) as Node<BaseNodeData> | undefined;
      if (!liveNode) return;
      const livePrompt = (liveNode.data?.prompt as string) ?? '';
      const livePresets = useAppStore.getState().userPresets;
      const resolved = resolvePresetAction(key, nodeType, livePrompt, livePresets);
      if (!resolved) return;
      const { node: newNode, edge } = createPresetNode(liveNode, resolved);
      addNodeWithEdge(newNode, edge);
      executeGeneration(newNode.id, newNode.data.prompt, resolved.postProcess, newNode.data);
    },
    [nodeId, addNodeWithEdge],
  );

  const actionMap: Record<string, (e: React.MouseEvent) => void> = {
    upload:     (e) => { e.stopPropagation(); onUpload?.(); },
    toggleMode: (e) => { e.stopPropagation(); onToggleMode?.(); },
    screenshot: (e) => { e.stopPropagation(); onScreenshot?.(); },
    fullscreen: (e) => { e.stopPropagation(); onFullscreen?.(); },
  };

  const renderActionButton = ({ key, label, icon, isPreset, onClick }: RenderedToolbarButton) => {
    if (key === 'toggleMode') {
      return (
        <AnimatedButton key={key} className="ftb-btn icon-only act-mode"
          data-tooltip={t(previewMode === '360' ? '切换到图片视图' : '切换到360全景')}
          aria-label={t('切换视图模式')} onClick={onClick}>
          {previewMode === '360'
            ? <Icon icon="mdi:image-outline" width={14} height={14} />
            : <Icon icon="mdi:rotate-3d" width={14} height={14} />}
        </AnimatedButton>
      );
    }

    return (
      <AnimatedButton key={key} className={`ftb-btn icon-only${isPreset ? ' act-preset' : ''}`}
        data-tooltip={label} aria-label={label} onClick={onClick}>
        <Icon icon={icon} width={14} height={14} />
      </AnimatedButton>
    );
  };

  return (
    <NodeToolbarLayout
      nodeId={nodeId}
      nodeType={nodeType}
      actions={actionMap}
      renderButton={renderActionButton}
      onPresetClick={handlePresetClick}
    />
  );
}

export default memo(PanoramaNodeToolbar);
