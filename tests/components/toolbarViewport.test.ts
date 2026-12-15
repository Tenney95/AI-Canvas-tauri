import { describe, expect, it } from 'vitest';
import { toolbarAnchorVisible, toolbarBounds, toolbarMenuPlacement, toolbarOverflow } from '../../src/components/nodes/shared/toolbar/useToolbarViewport';

describe('图片工具栏的可见范围', () => {
  const items = [
    { key: 'first', zone: 0, width: 50 },
    { key: 'plugin', zone: 0, width: 60 },
    { key: 'preset', zone: 1, width: 40 },
  ];
  const more = { width: 28, zone: 0, temporary: false };

  it('跟随底栏为停靠助手让位，独立窗口时恢复全宽', () => {
    const view = { left: 0, top: 0, right: 1280, bottom: 800 };
    const controls = { left: 8, top: 742, right: 780, bottom: 792 };
    const header = { left: 8, top: 8, right: 300, bottom: 52 };
    const sidebar = { left: 12, top: 160, right: 62, bottom: 480 };
    expect(toolbarBounds(view, view, controls, header, sidebar)).toEqual({ left: 70, top: 60, right: 780, bottom: 734 });
    expect(toolbarBounds(view, view, { ...controls, right: 1272 }).right).toBe(1272);
  });

  it('节点与可用画布还有交集时避让，离开视口后不在边缘留下工具栏', () => {
    const area = { left: 70, top: 60, right: 780, bottom: 734 };
    const node = { left: 765, top: 30, right: 905, bottom: 120 };
    expect(toolbarAnchorVisible(node, area)).toBe(true);
    expect(toolbarAnchorVisible({ ...node, left: 780 }, area)).toBe(false);
    expect(toolbarAnchorVisible({ ...node, bottom: 60 }, area)).toBe(false);
  });

  it('放不下时从末尾开始收起，保留分隔线、更多入口和原顺序', () => {
    expect(toolbarOverflow(items, 192, more)).toEqual([]);
    expect(toolbarOverflow(items, 191, more)).toEqual(['preset']);
    expect(toolbarOverflow(items, 139, more)).toEqual(['plugin', 'preset']);
    expect(toolbarOverflow(items, 70, more)).toEqual(['first', 'plugin', 'preset']);
    expect(toolbarOverflow(items, 140, { ...more, zone: 1 })).toEqual(['plugin', 'preset']);
  });

  it('正好放下所有按钮时不为用户已移除的更多入口占位', () => {
    expect(toolbarOverflow(items, 163, { ...more, temporary: true })).toEqual([]);
    expect(toolbarOverflow(items, 162, { ...more, temporary: true })).toEqual(['preset']);
  });
});

describe('宫格裁切与视频截帧菜单定位', () => {
  const area = { left: 8, top: 8, right: 792, bottom: 592 };

  it('以放大后的实际高度翻到下方，并将左侧偏移换回本地坐标', () => {
    const anchor = { left: 15, right: 45, top: 160, bottom: 195 };
    const placement = toolbarMenuPlacement(anchor, area, 200, 150, 1.25);
    expect(placement.below).toBe(true);
    expect(placement.shift).toBeCloseTo(62.4);
  });

  it('缩小后保留上方弹出，靠右时向左避让', () => {
    const anchor = { left: 760, right: 780, top: 128, bottom: 150 };
    const placement = toolbarMenuPlacement(anchor, area, 120, 100, 0.8);
    expect(placement.below).toBe(false);
    expect(placement.shift).toBeCloseTo(-47.5);
  });

  it('上下都放不下时选择较宽裕的一侧并限制高度', () => {
    const anchor = { left: 388, right: 412, top: 330, bottom: 354 };
    expect(toolbarMenuPlacement(anchor, area, 160, 420, 1)).toEqual({ below: false, shift: 0, maxHeight: 310 });
  });
});
