/** 输出历史统一留存规则。删除记录时，在同一个事务里记住原生画布的消费凭据。 */
import { isNativeCanvasId } from '../../types/project';
import { STORE_HISTORY, STORE_METADATA } from './schema';

export const nativeHistoryProjectionKey = (id: string) => `native-output-history-projected:${id}`;

export function historyDeletionTransaction(db: IDBDatabase, projectId: string): IDBTransaction {
  return db.transaction(isNativeCanvasId(projectId) ? [STORE_HISTORY, STORE_METADATA] : STORE_HISTORY, 'readwrite');
}

export function deleteHistoryRecord(store: IDBObjectStore, projectId: string, key: IDBValidKey): void {
  store.delete(key);
  if (isNativeCanvasId(projectId) && typeof key === 'string') {
    store.transaction.objectStore(STORE_METADATA).put({ id: nativeHistoryProjectionKey(key), projectId });
  }
}

export function projectHistoryRange(projectId: string, cursor?: { timestamp: number; id: string } | null): IDBKeyRange {
  const lower: [string, number, string] = [projectId, 0, ''];
  const upper: [string, number, string] = cursor
    ? [projectId, cursor.timestamp, cursor.id] : [projectId, Number.MAX_SAFE_INTEGER, '\uffff'];
  return IDBKeyRange.bound(lower, upper, false, Boolean(cursor));
}

export function deleteHistoryCursorEntries(store: IDBObjectStore, projectId: string, request: IDBRequest<IDBCursor | null>, retain = 0): void {
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    if (retain) {
      cursor.advance(retain);
      retain = 0;
      return;
    }
    deleteHistoryRecord(store, projectId, cursor.primaryKey);
    cursor.continue();
  };
}

export function pruneProjectHistory(store: IDBObjectStore, projectId: string): void {
  const request = store.index('projectId_timestamp_id').openKeyCursor(projectHistoryRange(projectId), 'prev');
  deleteHistoryCursorEntries(store, projectId, request, 16);
}
