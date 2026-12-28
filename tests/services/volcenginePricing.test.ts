/**
 * volcenginePricing — 回归测试：Volcengine price catalog。
 */
import { describe, expect, it } from 'vitest';
import { quoteVolcengineImage, quoteVolcengineVideo } from '../../src/services/billing/volcenginePricing';
import { sanitizeBillingError } from '../../src/services/billing/volcengineBillingService';

describe('Volcengine price catalog', () => {
  it('separates image models and pixel tiers', () => {
    expect(quoteVolcengineImage({ modelId: 'doubao-seedream-5-0-pro', inputImageCount: 2,
      outputCount: 1, width: 1536, height: 1536 }).amountMicros).toBe(320_000);
    expect(quoteVolcengineImage({ modelId: 'doubao-seedream-5-0-pro', inputImageCount: 0,
      outputCount: 1, width: 2048, height: 2048 }).amountMicros).toBe(600_000);
    expect(quoteVolcengineImage({ modelId: 'doubao-seedream-5-0-lite', inputImageCount: 0,
      outputCount: 3 }).amountMicros).toBe(660_000);
  });

  it('uses separate video-input tariffs when Usage is present', () => {
    const base = { modelId: 'volcengine/doubao-seedance-2-5-260628', durationSeconds: -1,
      resolution: '720p', ratio: 'adaptive', completionTokens: 10_000 };
    expect(quoteVolcengineVideo(base).amountMicros).toBe(700_000);
    expect(quoteVolcengineVideo({ ...base, inputVideoSeconds: 1 }).amountMicros).toBe(420_000);
  });

  it.each([
    ['2-0-260128', '480p', '16:9', 864, 496, 46],
    ['2-0-fast-260128', '480p', '9:16', 496, 864, 37],
    ['2-0-mini-260615', '480p', '1:1', 640, 640, 23],
    ['2-5-260628', '480p', '9:16', 480, 854, 70],
    ['2-5-260628', '480p', '16:9', 854, 480, 70],
    ['2-0-260128', '720p', '9:16', 720, 1280, 46],
    ['2-0-260128', '720p', '4:3', 1112, 834, 46],
    ['2-5-260628', '720p', '3:4', 834, 1112, 70],
    ['2-5-260628', '1080p', '21:9', 2206, 946, 77],
    ['2-0-260128', '4K', '1:1', 2880, 2880, 26],
  ] as const)('按 Seedance %s 的 %s、%s 输出像素估价', (version, resolution, ratio, width, height, rate) => {
    const quote = quoteVolcengineVideo({
      modelId: `volcengine/doubao-seedance-${version}`, durationSeconds: 5, resolution, ratio, fps: 24,
    });
    expect(quote.amountMicros).toBe(Math.ceil(5 * 24 * width * height / 1024) * rate);
    expect(quote.reason).toContain(`${width}×${height}`);
  });

  it('未收录的画幅不猜测尺寸，返回的用量仍可核算', () => {
    const input = { modelId: 'doubao-seedance-2.0', resolution: '720p', ratio: '2:3', durationSeconds: 5 };
    expect(quoteVolcengineVideo(input).amountMicros).toBeNull();
    expect(quoteVolcengineVideo({ ...input, completionTokens: 1000 }).amountMicros).toBe(46_000);
  });

  it('quotes the dated model ID shown in the video node', () => {
    const quote = quoteVolcengineVideo({ modelId: 'doubao-seedance-2-5-260628',
      durationSeconds: 5, resolution: '720p', ratio: '16:9', fps: 24 });
    expect(quote.amountMicros).toBe(7_560_000);
  });

  it('keeps unknown rules and automatic durations unpriced', () => {
    expect(quoteVolcengineVideo({ modelId: 'unknown', durationSeconds: 5,
      resolution: '720p', ratio: '16:9' }).amountMicros).toBeNull();
    expect(quoteVolcengineVideo({ modelId: 'doubao-seedance-2-5-260628', durationSeconds: -1,
      resolution: '720p', ratio: '16:9' }).amountMicros).toBeNull();
    expect(quoteVolcengineVideo({ modelId: 'doubao-seedance-2-0-fast-260128', durationSeconds: 5,
      resolution: '720p', ratio: '16:9' }).amountMicros).not.toBeNull();
  });

  it('does not persist raw provider error text', () => {
    expect(sanitizeBillingError('HTTP 429: Bearer secret')).toBe('HTTP 429');
    expect(sanitizeBillingError('任务失败: https://private.example/token')).toBe('方舟任务失败');
  });
});
