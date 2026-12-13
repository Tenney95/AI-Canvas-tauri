import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ProviderBadge from '../../src/components/shared/ProviderBadge';
import Select from '../../src/components/shared/Select';

describe('液态玻璃的控件边界', () => {
  it('普通下拉为玻璃锚点保留独立标识，不接管自定义输入按钮', () => {
    const props = { value: 'a', options: [{ value: 'a', label: 'Alpha' }], onChange: () => {} };
    const html = renderToStaticMarkup(<><Select {...props} /><Select {...props} /></>);
    const ids = [...html.matchAll(/data-liquid-select="([^"]+)"/g)].map(match => match[1]);
    expect(new Set(ids).size).toBe(2);
    expect(html.match(/value="a" selected/g)).toHaveLength(2);
    const custom = renderToStaticMarkup(<Select {...props} customInput={{ value: '自定义', onChange: () => {} }} />);
    expect(custom).not.toContain('data-liquid-select');
    expect(custom).toContain('role="combobox"');
  });

  it('仅金属厂商标识接入小玻璃面，仍保留可访问名称和无渲染器时的文字', () => {
    const props = { providerId: 'test-glass', fallbackName: 'Glass Test', fallbackBadge: 'GT' };
    const html = renderToStaticMarkup(<ProviderBadge {...props} appearance="metal" />);
    expect(html).toContain('data-liquid-metal="provider"');
    expect(html).toContain('aria-label="Glass Test"');
    expect(html).toContain('>GT<');
    expect(renderToStaticMarkup(<ProviderBadge {...props} />)).not.toContain('data-liquid-metal');
  });
});
