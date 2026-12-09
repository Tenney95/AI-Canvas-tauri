import { beforeEach, describe, expect, it, vi } from 'vitest';
import { corsSafeFetch } from '../../src/services/ai/httpTransport';
import {
  estimateMetasoSeedanceMicros, fetchMetasoH3YuanPerCredit, fetchMetasoVideoCredits, getMetasoSeedanceRates, METASO_QUOTE_TTL_MS,
} from '../../src/services/billing/metasoSeedancePricing';

vi.mock('../../src/services/ai/httpTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/ai/httpTransport')>(),
  corsSafeFetch: vi.fn(),
}));

const fetchMock = vi.mocked(corsSafeFetch);
const noMedia = { inputVideoSeconds: 0, inputAudioSeconds: 0, inputImageCount: 0 };

beforeEach(() => {
  fetchMock.mockReset();
});

describe('秘塔 Seedance 人民币参考起价', () => {
  it.each([
    ['seedance-2.0-mini', '480p', 560_000, 652_500],
    ['seedance-2.0-fast', '720p', 2_320_000, 2_537_500],
    ['seedance-2.0', '4K', 19_480_000, 21_750_000],
    ['seedance-2.5', '1080p', 14_440_000, 15_587_500],
  ] as const)('%s 按分辨率和参考视频时长计算微元', (model, resolution, withoutVideo, withVideo) => {
    const rates = getMetasoSeedanceRates(model, resolution)!;
    expect(estimateMetasoSeedanceMicros(rates, 4, 0)).toBe(withoutVideo);
    expect(estimateMetasoSeedanceMicros(rates, 4, 3.25)).toBe(withVideo);
    expect(estimateMetasoSeedanceMicros(rates, 4, null)).toBeNull();
    expect(estimateMetasoSeedanceMicros(rates, 3, 0)).toBeNull();
  });

  it('排除未收录的型号和分辨率组合', () => {
    expect(getMetasoSeedanceRates('MiniMax-H3', '480p')).toBeUndefined();
    expect(getMetasoSeedanceRates('seedance-2.0-mini', '4k')).toBeUndefined();
  });
});

describe('秘塔 Seedance 实时积分估价', () => {
  it('只向官方接口提交估价参数，且不发送凭据', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ errCode: 0, data: { totalCreditCost: 112.09 } }));
    const media = { inputVideoSeconds: 3.25, inputAudioSeconds: 2.5, inputImageCount: 1 };
    await expect(fetchMetasoVideoCredits('seedance-2.0-mini', '480p', 4, media, new AbortController().signal))
      .resolves.toBe(112.09);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('https://metaso.cn/api/minimax/v2/credits/estimate', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      credentials: 'omit', redirect: 'error', body: expect.any(String), signal: expect.any(AbortSignal),
    }, { sensitive: true });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      model: 'seedance-2.0-mini', resolution: '480p', outputVideoSeconds: 4, ...media,
      taskType: 'GENERATION', contextIrEnabled: false,
    });
  });

  it('音视频参考时长未知时不发送请求', async () => {
    const signal = new AbortController().signal;
    await expect(fetchMetasoVideoCredits('seedance-2.0', '720p', 4, { ...noMedia, inputVideoSeconds: null }, signal)).resolves.toBeNull();
    await expect(fetchMetasoVideoCredits('seedance-2.0', '720p', 4, { ...noMedia, inputAudioSeconds: null }, signal)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { errCode: 5, data: { totalCreditCost: 10 } },
    { errCode: 0, data: { totalCreditCost: '10' } },
    { errCode: 0, data: { totalCreditCost: -1 } },
    { errCode: 0 },
  ])('不采信响应 %j', async (body) => {
    fetchMock.mockResolvedValueOnce(Response.json(body));
    await expect(fetchMetasoVideoCredits('seedance-2.5', '1080p', 12, noMedia, new AbortController().signal)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('缓存按完整估价参数隔离，到期后重新报价', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      for (const totalCreditCost of [10, 20, 30]) {
        fetchMock.mockResolvedValueOnce(Response.json({ errCode: 0, data: { totalCreditCost } }));
      }
      const quote = (inputImageCount: number) => fetchMetasoVideoCredits(
        'seedance-2.0-fast', '720p', 6, { ...noMedia, inputImageCount }, new AbortController().signal,
      );
      await expect(quote(0)).resolves.toBe(10);
      await expect(quote(0)).resolves.toBe(10);
      await expect(quote(1)).resolves.toBe(20);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(1_000 + METASO_QUOTE_TTL_MS);
      await expect(quote(0)).resolves.toBe(30);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('秘塔 H3 实时积分估价', () => {
  it.each([['768P', 40.8], ['2K', 68]] as const)('按官网拼写提交 %s，音频时长未知仍按标准通道估价', async (resolution, credits) => {
    fetchMock.mockResolvedValueOnce(Response.json({ errCode: 0, data: { totalCreditCost: credits } }));
    const media = { ...noMedia, inputAudioSeconds: null };
    await expect(fetchMetasoVideoCredits('MiniMax-H3', resolution, 4, media, new AbortController().signal)).resolves.toBe(credits);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      model: 'MiniMax-H3', resolution, outputVideoSeconds: 4, ...noMedia,
      taskType: 'GENERATION', contextIrEnabled: false,
    });
  });

  it('参考视频时长未知时不发送估价请求', async () => {
    const media = { ...noMedia, inputVideoSeconds: null };
    await expect(fetchMetasoVideoCredits('MiniMax-H3', '768P', 4, media, new AbortController().signal)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('秘塔 H3 人民币参考折算', () => {
  let clockStart = 1_000_000;
  const nextClockStart = () => {
    clockStart += 3 * METASO_QUOTE_TTL_MS;
    return clockStart;
  };
  const retailPriceResponse = (packagePriceYuan: unknown, packageCredits: unknown) => Response.json({
    errCode: 0,
    data: { displayReference: { retailMaxPackage: { packagePriceYuan, packageCredits } } },
  });

  it.each([[4399, 0], [0, 1_281_994], [4399, '1281994']])('不使用无效套餐 %s 元 / %s 积分', async (price, credits) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nextClockStart());
    try {
      fetchMock.mockResolvedValueOnce(retailPriceResponse(price, credits));
      await expect(fetchMetasoH3YuanPerCredit(new AbortController().signal)).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('匿名读取官网零售套餐，缓存到期后使用更新的折算比例', async () => {
    const now = nextClockStart();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      fetchMock.mockResolvedValueOnce(retailPriceResponse(4399, 1_281_994))
        .mockResolvedValueOnce(retailPriceResponse(4399, 2_000_000));
      const signal = new AbortController().signal;
      const yuanPerCredit = await fetchMetasoH3YuanPerCredit(signal);
      expect(yuanPerCredit).toBe(4399 / 1_281_994);
      expect((40.8 * Number(yuanPerCredit)).toFixed(2)).toBe('0.14');
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith('https://metaso.cn/api/h3/prices', expect.objectContaining({
        method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error',
        cache: 'no-store', signal: expect.any(AbortSignal),
      }), { sensitive: true });
      await expect(fetchMetasoH3YuanPerCredit(signal)).resolves.toBe(4399 / 1_281_994);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + METASO_QUOTE_TTL_MS);
      await expect(fetchMetasoH3YuanPerCredit(signal)).resolves.toBe(4399 / 2_000_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
});
