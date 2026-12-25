import { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import type { BaseNodeData } from '../../types';
import { readModel3D } from '../../types/model3d';
import { getConvertFileSrc, isTauriEnv } from '../../services/fs/core';
import GooeyBtn from './shared/GooeyBtn';
import NodeLabel from './shared/NodeLabel';
import ResizeHandle from './shared/ResizeHandle';
import { useNodeRename } from './shared/useNodeRename';

/** A saved still only. The one interactive viewport is mounted by the application shell. */
function Model3DNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const { displayLabel, handleRename } = useNodeRename(id, data, t('3D 模型'));
  const binding = readModel3D(data.model3d)?.binding;
  const entry = useAppStore((s) => binding && s.dramaAssets.cinemaModels?.find((m) => m.id === binding.modelId));
  const index = entry?.versions.findIndex((v) => v.file.sha256 === binding?.revision && v.kind === binding.kind) ?? -1;
  const openNodeDialog = useAppStore((s) => s.openNodeDialog);
  const update = useAppStore((s) => s.updateNodeDataTransient);
  const commit = useAppStore((s) => s.commitToHistory);
  const width = data.nodeWidth || 320, height = data.nodeHeight || 240;
  const cover = data.filePath && getConvertFileSrc()?.(data.filePath);
  const missing = data.model3d && index < 0;
  return <div className="node-wrapper relative" style={{ width }}>
    <NodeLabel kind="ai-3d" label={displayLabel} displayId={data.displayId} nodeId={id} onRename={handleRename} />
    <div style={{ width, height }} className={`node director-node ${selected ? 'selected' : ''}`}
      onDoubleClick={(e) => { e.stopPropagation(); openNodeDialog(id); }}>
      <div className="node-preview director-preview">
        {cover && !missing ? <img src={cover} alt={entry?.name ?? ''} draggable={false}
          className="h-full w-full object-contain" loading="lazy" /> :
          <div className="flex flex-col items-center gap-2 px-3 text-center text-xs text-canvas-text-muted">
            <Icon icon="lucide:box" width={36} />
            {missing ? t('三维资产版本缺失，请重新选择') : isTauriEnv() ? t('导入模型 · 取景出图') : t('仅桌面版可查看本地模型')}
          </div>}
      </div>
      <div className="flex items-center gap-2 p-2">
        <span className="min-w-0 flex-1 truncate text-xs" title={entry?.name}>
          {entry && index >= 0 ? `${entry.name} · v${index + 1}` : t('3D 模型')}
        </span>
        <button type="button" className="nodrag nopan ui-btn ui-btn--secondary ui-btn--sm" onClick={() => openNodeDialog(id)}>
          <Icon icon="lucide:rotate-3d" width={14} />{t('进入交互')}
        </button>
      </div>
      <Handle type="target" position={Position.Left} id="left" className="node-handle handle-target handle-director">
        <GooeyBtn className="gooey-btn-left" hue={280} />
      </Handle>
    </div>
    <ResizeHandle nodeId={id} currentWidth={width} currentHeight={height} minWidth={240} minHeight={180}
      onResizeStart={commit} onResizeEnd={commit} onResize={(w, h) => update(id, { nodeWidth: w, nodeHeight: h })} />
  </div>;
}

export default memo(Model3DNode);
