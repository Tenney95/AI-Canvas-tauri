import { Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ToolbarButtonDef } from '../../src/types';

vi.mock('../../src/components/nodes/shared/toolbar/toolbarRegistry', () => ({ TOOLBAR_MORE_KEY: 'more' }));
vi.mock('../../src/components/nodes/shared/toolbar/ToolbarMoreMenu', () => ({
  default: ({ items, overflow = [], renderItem }: { items: ToolbarButtonDef[]; overflow?: string[]; renderItem: (key: string) => ReactNode }) => (
    <aside>{[...overflow, ...items.map((item) => item.key)].map((key) => <Fragment key={key}>{renderItem(key)}</Fragment>)}</aside>
  ),
}));

import ToolbarZones from '../../src/components/nodes/shared/toolbar/ToolbarZones';

describe('工具栏共享分区', () => {
  it.each([undefined, 'ftb-divider pano-toolbar-divider'])('保留自定义排序、插件、隐藏项和分隔样式 %s', (dividerClassName) => {
    const hiddenButtons = [{ key: 'hidden', label: '隐藏项', icon: 'mdi:test', defaultZone: 'first' }];
    const html = renderToStaticMarkup(<ToolbarZones
      zones={[
        { id: 'first', name: '首区', buttonKeys: ['plugin:tool', 'missing', 'more'] },
        { id: 'empty', name: '空区', buttonKeys: [] },
        { id: 'last', name: '末区', buttonKeys: ['preset'] },
      ]}
      hiddenButtons={hiddenButtons}
      renderButton={(key) => key === 'missing' ? null : <button key={key}>{key}</button>}
      dividerClassName={dividerClassName}
    />);
    expect(html.indexOf('plugin:tool')).toBeLessThan(html.indexOf('<aside>'));
    expect(html.indexOf('hidden')).toBeLessThan(html.indexOf('preset'));
    expect(html).not.toContain('missing');
    expect((html.match(/img-toolbar-zone nodrag/g) ?? [])).toHaveLength(3);
    const divider = dividerClassName ?? 'ftb-divider img-toolbar-main-divider';
    expect(html.split(`class="${divider}"`)).toHaveLength(3);
  });

  it('空布局不产生容器，单区保留更多入口且无分隔线', () => {
    const renderButton = vi.fn(() => null);
    expect(renderToStaticMarkup(<ToolbarZones zones={[]} hiddenButtons={[]} renderButton={renderButton} />)).toBe('');
    const html = renderToStaticMarkup(<ToolbarZones
      zones={[{ id: 'only', name: '唯一区', buttonKeys: ['more'] }]}
      hiddenButtons={[]}
      renderButton={renderButton}
    />);
    expect(html).toContain('<aside></aside>');
    expect(html).not.toContain('ftb-divider');
    expect(renderButton).not.toHaveBeenCalled();
  });

  it('图片栏按原顺序收纳溢出项，保留用户已隐藏的操作并避免尾部分隔线', () => {
    const html = renderToStaticMarkup(<ToolbarZones
      zones={[
        { id: 'first', name: '首区', buttonKeys: ['a', 'more', 'plugin:tool'] },
        { id: 'last', name: '末区', buttonKeys: ['preset'] },
      ]}
      hiddenButtons={[{ key: 'hidden', label: '隐藏项', icon: 'mdi:test', defaultZone: 'first' }]}
      overflow={['plugin:tool', 'preset']}
      renderButton={(key, measuring) => <button key={key}>{measuring ? '测量' : key}</button>}
    />);
    expect(html).toContain('<aside><button>plugin:tool</button><button>preset</button><button>hidden</button></aside>');
    expect(html).toContain('data-toolbar-key="plugin:tool" inert=""');
    expect(html).not.toContain('ftb-divider');
  });

  it('用户移除更多时，临时入口只在窄窗口提供当前溢出项', () => {
    const render = (overflow: string[]) => renderToStaticMarkup(<ToolbarZones
      zones={[{ id: 'first', name: '首区', buttonKeys: ['copy', 'preset'] }]}
      hiddenButtons={[{ key: 'hidden', label: '隐藏项', icon: 'mdi:test', defaultZone: 'first' }]}
      overflow={overflow}
      renderButton={(key) => <button key={key}>{key}</button>}
    />);
    expect(render([])).toContain('data-temporary="" inert=""');
    expect(render(['preset'])).toContain('data-temporary=""><aside><button>preset</button></aside>');
  });
});
