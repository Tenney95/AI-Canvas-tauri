import type { ReactNode } from 'react';
import type { ToolbarButtonDef, ToolbarLayout } from '../../../../types';
import ToolbarMoreMenu from './ToolbarMoreMenu';
import { TOOLBAR_MORE_KEY } from './toolbarRegistry';

interface ToolbarZonesProps {
  zones: ToolbarLayout['zones'];
  hiddenButtons: ToolbarButtonDef[];
  renderButton: (key: string, measuring?: boolean) => ReactNode;
  dividerClassName?: string;
  overflow?: string[];
}

/** 只共享正常态分区；按钮业务、编辑态和弹窗仍由各节点管理。 */
export default function ToolbarZones({
  zones,
  hiddenButtons,
  renderButton,
  overflow,
  dividerClassName = 'ftb-divider img-toolbar-main-divider',
}: ToolbarZonesProps) {
  if (overflow) {
    const hasMore = zones.some((zone) => zone.buttonKeys.includes(TOOLBAR_MORE_KEY));
    const slots = zones.map((zone, index) => {
      const keys = !hasMore && index === zones.length - 1 ? [...zone.buttonKeys, TOOLBAR_MORE_KEY] : zone.buttonKeys;
      const buttons = keys.flatMap((key) => {
        const more = key === TOOLBAR_MORE_KEY;
        const measuring = more ? !hasMore && !overflow.length : overflow.includes(key);
        const button = more
          ? <ToolbarMoreMenu items={hasMore ? hiddenButtons : []} overflow={overflow} renderItem={renderButton} />
          : renderButton(key, measuring);
        if (!button) return [];
        return [{ measuring, element: (
          <div key={key} data-toolbar-key={key} data-temporary={more && !hasMore ? '' : undefined} inert={measuring}>
            {button}
          </div>
        ) }];
      });
      return { id: zone.id, buttons, visible: buttons.some((item) => !item.measuring) };
    });
    const last = slots.findLastIndex((zone) => zone.visible);
    return slots.map((zone, index) => (
      <div key={zone.id} className="img-toolbar-zone nodrag" inert={!zone.visible}>
        {zone.buttons.map((item) => item.element)}
        {zone.visible && index < last && <div className={dividerClassName} />}
      </div>
    ));
  }
  return zones.map((zone, index) => (
    <div key={zone.id} className="img-toolbar-zone nodrag">
      {zone.buttonKeys.map((key) => key === TOOLBAR_MORE_KEY
        ? <ToolbarMoreMenu key={key} items={hiddenButtons} renderItem={renderButton} />
        : renderButton(key))}
      {index < zones.length - 1 && <div className={dividerClassName} />}
    </div>
  ));
}
