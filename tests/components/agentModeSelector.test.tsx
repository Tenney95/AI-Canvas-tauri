import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AgentModeSelector from '../../src/components/chat/AgentModeSelector';
import { setLocale } from '../../src/i18n';

afterEach(() => setLocale('zh-CN'));

describe('Agent 模式的执行提示', () => {
  it.each([
    ['zh-CN', '需逐次确认', '自动执行', '可能产生费用'],
    ['en-US', 'confirmation before each', 'automatically runs', 'Charges may apply'],
    ['ja-JP', 'たびに確認', '自動で実行', '料金が発生'],
    ['ko-KR', '매번 확인', '자동으로 실행', '요금이 발생'],
  ])('%s 区分协作确认与自主执行，向读屏和鼠标用户说明费用风险', (locale, confirm, automatic, cost) => {
    setLocale(locale);
    const html = renderToStaticMarkup(<AgentModeSelector mode="autonomous" onChange={vi.fn()} />);
    const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map(([tag]) => tag);
    const collaborative = buttons.find((tag) => tag.includes('aria-label="B '));
    const autonomous = buttons.find((tag) => tag.includes('aria-label="C '));
    expect(autonomous).toContain('aria-pressed="true"');
    for (const attr of ['aria-label', 'data-tooltip']) {
      const label = new RegExp(attr + '="([^"]+)"');
      const automaticHint = autonomous?.match(label)?.[1];
      expect(automaticHint).toContain(automatic);
      expect(automaticHint).toContain(cost);
      expect(collaborative?.match(label)?.[1]).toContain(confirm);
    }
  });
});
