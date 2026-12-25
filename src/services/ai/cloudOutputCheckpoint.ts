/** 以项目、尝试、远端任务、产物序号和源身份为界。旧记录缺少身份时仍允许普通下载。 */
import type { MediaTaskReceipt } from '../../types/aiTypes';
import type { CloudWorkflowOutput } from '../../types/workflowApi';
import { captureSavedMediaFile, restoreSavedMediaFile, safeDeliveryPath, type SavedMediaFile } from '../fs/mediaDeliveryCheckpoint';
import { openDB, STORE_METADATA } from '../indexedDb/schema';
import { sha256BytesHex } from '../mediaDataUrl';

interface Checkpoint {
  digest: string;
  file: SavedMediaFile;
  localSource: boolean;
  kind: CloudWorkflowOutput['kind'];
  nodeId?: string;
}
interface Snapshot { parts: Checkpoint[]; complete?: string[] }
const sessionComplete = new Map<string, string[]>();
const session = new Map<string, Map<number, { digest: string; output: CloudWorkflowOutput }>>();

function key(receipt: MediaTaskReceipt) {
  return 'cloud-delivery:' + JSON.stringify([receipt.projectId, receipt.attemptId, receipt.taskId]);
}

async function readCheckpoints(id: string): Promise<Snapshot> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readonly');
    const request = tx.objectStore(STORE_METADATA).get(id);
    tx.oncomplete = () => {
      const parts = request.result?.parts;
      const complete = request.result?.complete;
      resolve({ parts: Array.isArray(parts) && parts.length <= 128 ? parts : [],
        complete: Array.isArray(complete) && complete.length <= 128
          && complete.every((entry) => typeof entry === 'string' && /^[a-f0-9]{64}$/.test(entry)) ? complete : undefined });
    };
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

async function saveCheckpoints(id: string, parts?: Checkpoint[], complete?: string[]): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite');
    const store = tx.objectStore(STORE_METADATA);
    if (parts) store.put({ id, parts, complete });
    else store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

export function releaseCloudOutputs(receipt: MediaTaskReceipt): void {
  if (!receipt.attemptId || !receipt.taskId) return;
  const id = key(receipt);
  session.delete(id);
  sessionComplete.delete(id);
  void saveCheckpoints(id).catch(() => undefined);
}

export async function cloudOutputCheckpoint(receipt?: MediaTaskReceipt) {
  if (!receipt?.attemptId || !receipt.taskId) return;
  const id = key(receipt);
  const { parts, complete }: Snapshot = await readCheckpoints(id).catch(() => ({ parts: [] }));
  const digest = (index: number, output: CloudWorkflowOutput) => sha256BytesHex(new TextEncoder()
    .encode(JSON.stringify([index, output.kind, output.nodeId, output.url])));
  return {
    // 全部产物保存后才写有序摘要。即便平台随后失联，也能只恢复未完成的消息或画布写入。
    async seal(outputs: CloudWorkflowOutput[]) {
      if (!outputs.length || outputs.length > 128) return;
      const hashes = await Promise.all(outputs.map((output, index) => digest(index, output)));
      if (hashes.some((hash, index) => session.get(id)?.get(index)?.digest !== hash && parts[index]?.digest !== hash)) return;
      if (session.has(id)) sessionComplete.set(id, hashes);
      await saveCheckpoints(id, parts, hashes);
    },
    async restoreComplete(kind: CloudWorkflowOutput['kind']) {
      const hashes = sessionComplete.get(id) ?? complete;
      if (!hashes?.length) return;
      const outputs: CloudWorkflowOutput[] = [];
      for (const [index, hash] of hashes.entries()) {
        const cached = session.get(id)?.get(index);
        if (cached?.digest === hash && cached.output.kind === kind) {
          outputs.push({ ...cached.output });
          continue;
        }
        const part = parts[index];
        if (!part || part.digest !== hash || part.kind !== kind) return;
        const restored = await restoreSavedMediaFile(receipt.projectId, part.file, kind);
        if (!restored) return;
        // 断点不保存 URL、鉴权信息或绝对路径，重启后以项目内已验证的文件作为来源。
        outputs.push({ kind, ...restored, sourceUrl: restored.url, ...(part.nodeId ? { nodeId: part.nodeId } : {}) });
      }
      return outputs;
    },
    async restore(index: number, output: CloudWorkflowOutput): Promise<CloudWorkflowOutput | undefined> {
      const cached = session.get(id)?.get(index);
      const part = parts[index];
      if (!cached && !part) return;
      const expected = await digest(index, output);
      if (cached?.digest === expected) return { ...cached.output };
      if (!part || part.digest !== expected) return;
      const restored = await restoreSavedMediaFile(receipt.projectId, part.file, output.kind);
      if (restored) return { ...output, ...restored, sourceUrl: part.localSource ? restored.url : output.url };
    },
    async save(index: number, source: CloudWorkflowOutput, saved: CloudWorkflowOutput) {
      if (index >= 128 || !saved.filePath) return;
      const hash = await digest(index, source);
      const file = await captureSavedMediaFile(receipt.projectId, saved.filePath, source.kind);
      if (file) {
        parts[index] = { digest: hash, file, kind: source.kind, localSource: saved.url === saved.sourceUrl,
          ...(source.nodeId && /^[a-z0-9_-]{1,128}$/i.test(source.nodeId) ? { nodeId: source.nodeId } : {}) };
        await saveCheckpoints(id, parts);
      } else if (safeDeliveryPath(saved.filePath)) {
        // 仅提供相对引用、没有可解析本机目录的宿主，在原会话内复用。绝对路径不得写入快照。
        const cached = session.get(id) ?? new Map();
        cached.set(index, { digest: hash, output: { ...saved } });
        session.set(id, cached);
      }
    },
  };
}
