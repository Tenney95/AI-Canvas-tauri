/** 大型 v4 校验只交给固定后台模块。保留小包和无 Worker 环境的有界直接读取。 */
import type { ValidatedProjectArchiveV4 } from '../../types/projectArchiveV4';
import type { ArchiveAssetDigest } from './projectExchangeDomain';
import { readProjectArchiveV4 } from './projectArchiveV4';

type Input = { texts: Record<string, string>; assets: ArchiveAssetDigest[] };
export type ArchiveReadRequest = Input;
export type ArchiveReadResult = { ok: true; value: ValidatedProjectArchiveV4 } | { ok: false };

let tail = Promise.resolve();
let admitted = 0;

async function validate({ texts, assets }: Input): Promise<ValidatedProjectArchiveV4> {
  if (typeof Worker === 'undefined') throw new Error('当前环境无法启动项目校验后台任务');
  const worker = new Worker(new URL('./archiveReadWorker.ts', import.meta.url), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ValidatedProjectArchiveV4>((resolve, reject) => {
      const fail = () => reject(new Error('项目归档校验失败，请检查文件并重试'));
      timer = setTimeout(fail, 120_000);
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.onmessage = (event: MessageEvent<ArchiveReadResult>) => {
        const result = event.data;
        if (!result?.ok || result.value?.manifest?.formatVersion !== 4 || !result.value.snapshot
          || !result.value.payload || result.value.assets?.length !== assets.length) return fail();
        resolve(result.value);
      };
      worker.postMessage({ texts, assets });
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

export async function readArchiveInBackground(texts: Record<string, string>, assets: ArchiveAssetDigest[] = []) {
  const units = Object.values(texts).reduce((n, text) => n + text.length, 0);
  if (units <= 512 * 1024 && assets.length <= 512) return readProjectArchiveV4(texts, assets);
  if (admitted >= 3) throw new Error('项目归档校验任务过多，请稍后重试');
  admitted++;
  const input = { texts: { ...texts }, assets: assets.map((asset) => ({ ...asset })) };
  const result = tail.then(() => validate(input));
  tail = result.then(() => undefined, () => undefined);
  try { return await result; } finally { admitted--; }
}
