import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import VolcengineCostEstimate from '../../src/components/nodes/shared/VolcengineCostEstimate';

function renderImagePrice(aspectRatio: string, imageSize: string, model: string) {
  return renderToStaticMarkup(<VolcengineCostEstimate
    data={{ label: '图片', type: 'ai-image', provider: 'volcengine', model, imageSize, aspectRatio }}
    onOpenRecords={() => {}}
  />);
}

describe('方舟图片自适应比例估价', () => {
  it.each(['自适应', 'auto', 'adaptive'])('按尺寸计价的模型在 %s 时等待实际尺寸', (ratio) => {
    const model = 'volcengine/doubao-seedream-5-0-pro-260628';
    for (const size of ['1K', '2K']) {
      const html = renderImagePrice(ratio, size, model);
      expect(html).toContain('待估价，查看火山方舟用量记录');
      expect(html).not.toContain('预计 ¥');
    }
  });

  it('固定单价的模型不需要等待实际尺寸', () => {
    const model = 'volcengine/doubao-seedream-5-0-flash-260915';
    expect(renderImagePrice('adaptive', '2K', model)).toContain('预计 ¥0.12，查看火山方舟用量记录');
  });
});
