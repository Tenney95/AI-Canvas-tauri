/** 仅运行现有 v4 内容校验，不传递文件路径、数据库句柄或原始错误。 */
import type { ArchiveReadRequest, ArchiveReadResult } from './archiveReadClient';
import { readProjectArchiveV4 } from './projectArchiveV4';

const scope = self as unknown as {
  onmessage: (event: MessageEvent<ArchiveReadRequest>) => void;
  postMessage: (result: ArchiveReadResult) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    const value = await readProjectArchiveV4(data.texts, data.assets);
    scope.postMessage({ ok: true, value });
  } catch { scope.postMessage({ ok: false }); }
};
