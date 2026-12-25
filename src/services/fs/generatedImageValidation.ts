import { isTauriAssetUrl } from '../../utils/mediaUrl';
import { getAssetUrlFromPath } from './core';

const INVALID_IMAGE = '图片原件无法解码或实际尺寸无效';

/** 只解码已经落到受控目录的原件，不再请求远端地址，也不改变动态图片和矢量图的字节。 */
export async function verifyGeneratedImage(path: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const url = await getAssetUrlFromPath(path);
  signal?.throwIfAborted();
  if (!isTauriAssetUrl(url)) throw new Error('项目目录或本地媒体地址不可用');
  const image = new Image();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal?.reason ?? new DOMException('图片读取已取消', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => reject(new Error('读取图片原件超时')), 30_000);
    });
    image.src = url;
    await Promise.race([image.decode(), interrupted]);
    signal?.throwIfAborted();
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 64 * 1024 * 1024) {
      throw new Error(INVALID_IMAGE);
    }
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error(INVALID_IMAGE, { cause });
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    image.removeAttribute('src');
  }
}
