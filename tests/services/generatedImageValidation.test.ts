import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAssetUrlFromPath } from '../../src/services/fs/core';
import { verifyGeneratedImage } from '../../src/services/fs/generatedImageValidation';

vi.mock('../../src/services/fs/core', () => ({
  getAssetUrlFromPath: vi.fn(async (path: string) => 'asset://localhost/' + path),
}));

describe('generated image validation', () => {
  const decode = vi.fn(async () => {});
  const release = vi.fn();
  let width = 0;
  beforeEach(() => {
    width = 512;
    vi.stubGlobal('Image', class {
      naturalWidth = width;
      naturalHeight = 1024;
      decode = decode;
      removeAttribute = release;
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it.each(['png', 'gif', 'avif', 'svg', 'webp'])('accepts decodable %s originals without transcoding', async ext => {
    await verifyGeneratedImage('stage/image.' + ext);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith('src');
  });

  it('rejects text masquerading as an image even with plausible dimensions', async () => {
    decode.mockRejectedValueOnce(new Error('decode'));
    await expect(verifyGeneratedImage('stage/a.png')).rejects.toThrow('图片原件无法解码');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([0, 65537])('rejects invalid or excessive dimensions (%d)', async value => {
    width = value;
    await expect(verifyGeneratedImage('stage/a.png')).rejects.toThrow('实际尺寸无效');
  });

  it('never follows a remote URL to check file contents', async () => {
    vi.mocked(getAssetUrlFromPath).mockResolvedValueOnce('https://example.invalid/image.png');
    await expect(verifyGeneratedImage('stage/a.png')).rejects.toThrow('本地媒体地址不可用');
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([true, false])('releases the decoder and timer after abort or timeout (abort %s)', async abort => {
    vi.useFakeTimers();
    decode.mockReturnValueOnce(new Promise<void>(() => {}));
    const controller = new AbortController();
    const pending = verifyGeneratedImage('stage/a.png', controller.signal);
    const rejected = abort ? expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      : expect(pending).rejects.toThrow('图片原件无法解码');
    await vi.advanceTimersByTimeAsync(1);
    if (abort) controller.abort();
    else await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
