/**
 * ToolbarMoreMenu — 收纳用户从节点工具栏隐藏的内置按钮。
 */
import { useT } from '../../../../i18n';
import { memo, useCallback, type ReactNode } from 'react';
import { Icon } from '@iconify/react';
import type { ToolbarButtonDef } from '../../../../types';
import AnimatedButton from '../../../shared/AnimatedButton';
import { useToolbarMenu } from './useToolbarViewport';

interface ToolbarMoreMenuProps {
  items: ToolbarButtonDef[];
  overflow?: string[];
  renderItem: (key: string) => ReactNode;
}

function ToolbarMoreMenu({ items, overflow = [], renderItem }: ToolbarMoreMenuProps) {
  const t = useT();
  const { open, setOpen, wrapper, menu } = useToolbarMenu(10);
  const keys = [...overflow, ...items.map((item) => item.key)];

  const toggleMenu = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    setOpen((current) => !current);
  }, [setOpen]);

  return (
    <div ref={wrapper} className="toolbar-more-wrap nodrag">
      <AnimatedButton
        type="button"
        className={`ftb-btn icon-only act-more${open ? ' is-active' : ''}`}
        data-tooltip={t('更多')}
        aria-label={t('更多')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggleMenu}
      >
        <Icon icon="mdi:dots-horizontal" width={14} height={14} />
      </AnimatedButton>

      {open && (
        <div
          ref={menu}
          className="toolbar-more-menu nodrag"
          role="menu"
          aria-label={t('已隐藏的工具栏按钮')}
          onClickCapture={(event) => {
            const button = (event.target as Element).closest('button');
            if (button && !button.matches('.multigrid-wrap > button')) setOpen(false);
          }}
          onClick={(event) => event.stopPropagation()}
        >
          {keys.length > 0 ? (
            keys.map((key) => (
              <div key={key} className="toolbar-more-menu-item">
                {renderItem(key)}
              </div>
            ))
          ) : (
            <div className="toolbar-more-menu-empty">{t('暂无隐藏按钮')}</div>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(ToolbarMoreMenu);
