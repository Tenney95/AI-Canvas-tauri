/**
 * ConnectionMenu 连线目标选择菜单 — 从节点输出 Handle 拖出连线时弹出，选择要创建的目标节点类型
 * 自动检测屏幕边界，避免溢出
 */
import { memo } from 'react';
import { Icon } from '@iconify/react';
import type { NodeType } from '../../types';
import type { BaseNodeData } from '../../types';
import type { Node as RFNode } from '@xyflow/react';
import { calcFixedPosition } from '../../utils/popupPosition';
import { useT } from '../../i18n';
import type { ConnectionMenuDirection } from '../../hooks/useConnectionDropMenu';

interface ConnectionMenuOption {
  label: string;
  type: NodeType;
}

interface ConnectionMenuProps {
  visible: boolean;
  position: { x: number; y: number };
  sourceNodeType: string;
  direction: ConnectionMenuDirection;
  sourceNode: RFNode<BaseNodeData> | undefined;
  selectionCount?: number;
  menuRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (option: ConnectionMenuOption) => void;
  connectionMenuMap: Record<string, ConnectionMenuOption[]>;
}

const iconColors: Record<string, string> = {
  'ai-text': 'text-[var(--node-text-light)] bg-[var(--node-text-bg)]',
  'ai-agent': 'text-indigo-400 bg-indigo-500/15',
  'ai-image': 'text-[var(--node-image-light)] bg-[var(--node-image-bg)]',
  'ai-video': 'text-[var(--node-video-light)] bg-[var(--node-video-bg)]',
  'ai-audio': 'text-[var(--node-audio-light)] bg-[var(--node-audio-bg)]',
  'ai-animation': 'text-brand-light bg-brand/10',
  'ai-3d': 'text-brand-light bg-brand/10',
  'ai-panorama': 'text-[var(--node-panorama-light)] bg-[var(--node-panorama-bg)]',
};

const MENU_W = 260;

function ConnectionMenu({
  visible,
  position,
  sourceNodeType,
  direction,
  sourceNode,
  selectionCount,
  menuRef,
  onSelect,
  connectionMenuMap,
}: ConnectionMenuProps) {
  const t = useT();
  const items = connectionMenuMap[sourceNodeType];
  if (!visible || !items?.length) return null;

  const height = items.length > 6 ? 400 : 350;
  const { left, top } = calcFixedPosition(position.x, position.y, MENU_W, height);
  // 避让后仍从实际松手点展开。短菜单可能小于估算高度，将原点限制在表面内。
  const transformOrigin = `clamp(0px, ${position.x - left}px, 100%) clamp(0px, ${position.y - top}px, 100%)`;

  return (
    <div
      ref={menuRef}
      className="ui-menu ui-scroll canvas-connection-menu nowheel"
      style={{ left, top, width: MENU_W, maxHeight: `min(${height}px, 100vh - 16px)`, transformOrigin }}
    >
      {/* Header */}
      <div className="px-3 py-2.5 border-b border-canvas-border">
        <div className="text-[11px] font-medium text-canvas-text-muted uppercase mb-1">
          {direction === 'input' ? t('创建上游输入') : t('引用该节点生成')}
        </div>
        <div className="text-xs text-canvas-text-secondary truncate">
          {selectionCount ? `已选 ${selectionCount} 个节点` : sourceNode?.data?.label ?? t('节点')}
        </div>
      </div>

      {/* Menu items */}
      <div className="p-1.5 space-y-0.5">
        {items.map((opt) => {
          const color = iconColors[opt.type] ?? 'text-canvas-text-secondary bg-canvas-hover';

          return (
            <button
              type="button"
              key={`${opt.type}-${opt.label}`}
              onClick={() => onSelect(opt)}
              className="ui-menu__item"
            >
              <div className={`w-8 h-8 rounded-md ${color} flex items-center justify-center shrink-0`}>
                {opt.type === 'ai-agent' ? <Icon icon="mdi:robot-outline" width={16} /> : opt.type === 'ai-3d' ? <Icon icon="lucide:box" width={16} /> : opt.type === 'ai-panorama' ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="10" />
                    <ellipse cx="12" cy="12" rx="6" ry="10" />
                    <line x1="12" y1="2" x2="12" y2="22" />
                    <line x1="2" y1="12" x2="22" y2="12" />
                  </svg>
                ) : opt.type === 'ai-text' ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="4 7 4 4 20 4 20 7" />
                    <line x1="9" y1="20" x2="15" y2="20" />
                    <line x1="12" y1="4" x2="12" y2="20" />
                  </svg>
                ) : opt.type === 'ai-image' ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <polyline points="21 15 16 10 5 21" />
                  </svg>
                ) : opt.type === 'ai-video' ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polygon points="23 7 16 12 23 17 23 7" />
                    <rect x="1" y="5" width="15" height="14" rx="2" />
                  </svg>
                ) : opt.type === 'ai-animation' ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="5" width="14" height="14" rx="2" />
                    <path d="M7 3h12a2 2 0 0 1 2 2v12" />
                    <path d="m9 9 5 3-5 3V9Z" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M9 18V5l12-2v13" />
                    <circle cx="6" cy="18" r="3" />
                    <circle cx="18" cy="16" r="3" />
                  </svg>
                )}
              </div>
              <span>{t(opt.label)}</span>
              {opt.type === 'ai-panorama' && (
                <span className={`ml-auto rounded px-1.5 py-0.5 text-[10px] ${color}`}>
                  {t('全景')}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default memo(ConnectionMenu);
