import type { MouseEvent, ReactNode } from 'react';
import type { NodeType } from '../../../../types';
import { useToolbarEdit } from '../../../../hooks/useToolbarEdit';
import { useAppStore } from '../../../../store/useAppStore';
import { useNodePluginToolbar } from './NodePluginToolbarButtons';
import { executeToolbarPreset, resolvePresetDef } from './presetAction';
import ToolbarEditor from './ToolbarEditor';
import { getHiddenDefaultToolbarButtons } from './toolbarRegistry';
import ToolbarZones from './ToolbarZones';

export interface RenderedToolbarButton {
  key: string;
  label: string;
  icon: string;
  isPreset: boolean;
  onClick: (event: MouseEvent) => void;
}

interface NodeToolbarLayoutProps {
  nodeId: string;
  nodeType: 'ai-audio' | 'ai-video' | 'ai-text' | 'ai-panorama';
  pluginNodeType?: NodeType;
  actions: Partial<Record<string, RenderedToolbarButton['onClick']>>;
  renderButton: (button: RenderedToolbarButton) => ReactNode;
  uploadOnly?: boolean;
  isButtonVisible?: (key: string) => boolean;
  onPresetClick?: (key: string) => void;
}

export default function NodeToolbarLayout({
  nodeId, nodeType, pluginNodeType, actions, renderButton, uploadOnly, isButtonVisible, onPresetClick,
}: NodeToolbarLayoutProps) {
  const text = nodeType === 'ai-text';
  const panorama = nodeType === 'ai-panorama';
  const edit = useToolbarEdit({ nodeType, pluginNodeType });
  const plugin = useNodePluginToolbar({ nodeId, ...(text ? { iconSize: 12, rounded: true } : {}) });
  const userPresets = useAppStore((state) => state.userPresets);
  const hiddenButtons = getHiddenDefaultToolbarButtons(edit.registry, edit.activeButtonKeys);

  const renderAction = (key: string) => {
    if (isButtonVisible && !isButtonVisible(key)) return null;
    const pluginButton = plugin.renderButton(key);
    if (pluginButton) return pluginButton;
    const def = edit.registry.find((button) => button.key === key);
    const button = def ?? resolvePresetDef(key, nodeType, userPresets);
    if (!button) return null;
    const onClick = actions[key] ?? ((event: MouseEvent) => {
      event.stopPropagation();
      if (onPresetClick) onPresetClick(key);
      else executeToolbarPreset(key, nodeType, nodeId);
    });
    return renderButton({ key, label: button.label, icon: button.icon, isPreset: !def, onClick });
  };

  if (!uploadOnly && edit.isEditing) return <ToolbarEditor edit={edit} nodeType={nodeType} />;

  const toolbarClass = text ? 'text-toolbar' : panorama ? 'pano-toolbar' : 'img-toolbar';
  const mainClass = panorama ? 'pano-toolbar-main nodrag' : 'img-toolbar-main nodrag';
  const buttons = uploadOnly
    ? <div className="img-toolbar-zone nodrag">{renderAction('upload')}</div>
    : <ToolbarZones
      zones={edit.layout.zones}
      hiddenButtons={isButtonVisible ? hiddenButtons.filter((button) => isButtonVisible(button.key)) : hiddenButtons}
      renderButton={renderAction}
      dividerClassName={panorama ? 'ftb-divider pano-toolbar-divider' : undefined}
    />;

  return (
    <>
      <div className={`node-floating-toolbar ${toolbarClass} nodrag`} {...(!uploadOnly ? edit.longPressHandlers : {})}>
        {text ? buttons : <div className={mainClass}>{buttons}</div>}
      </div>
      {!uploadOnly && plugin.dialog}
    </>
  );
}
