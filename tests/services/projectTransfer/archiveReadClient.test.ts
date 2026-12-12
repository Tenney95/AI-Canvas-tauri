/** 大包校验失败后不得转到界面线程重跑，后台任务必须回收。 */
import { afterEach, expect, it, vi } from 'vitest';
import { readArchiveInBackground } from '../../../src/services/projectTransfer/archiveReadClient';

afterEach(() => vi.unstubAllGlobals());
it('queues large validations, bounds waiting requests and closes failed workers', async () => {
  const terminate = vi.fn();
  const pending: (() => void)[] = [];
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onerror!: () => void;
    postMessage() { pending.push(() => this.onerror()); }
  });
  const text = { 'manifest.json': ' '.repeat(512 * 1024 + 1) };
  const jobs = Array.from({ length: 3 }, () => readArchiveInBackground(text).catch((err: Error) => err.message));
  await expect(readArchiveInBackground(text)).rejects.toThrow('任务过多');
  for (const job of jobs) {
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!();
    expect(await job).toContain('校验失败');
  }
  expect(terminate).toHaveBeenCalledTimes(3);
});
