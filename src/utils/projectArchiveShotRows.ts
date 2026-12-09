/** 归档投影时消除同一画布内不同分镜表的重复镜头行 ID，并同步重绑对应镜头引用。 */
import { sha256BytesHex } from '../services/mediaDataUrl';
import { parseShotlistRowMentionId } from '../types/shotlist';

const SHOT_MENTION_PATTERN = /@\{([^:{}]+):([^}]*)\}/g;
const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rewriteShotMentions(value: unknown, remaps: ReadonlyMap<string, string>, depth = 0): unknown {
  if (depth > 48) return value;
  if (typeof value === 'string') {
    if (!value.includes('/shot/')) return value;
    return value.replace(SHOT_MENTION_PATTERN, (token, rawId: string, label: string) => {
      if (!rawId.includes('/shot/')) return token;
      const parsed = parseShotlistRowMentionId(rawId);
      if (!parsed) return token;
      const nextRowId = remaps.get(`${parsed.nodeId}\0${parsed.rowId}`);
      return nextRowId ? `@{${parsed.nodeId}/shot/${nextRowId}:${label}}` : token;
    });
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = rewriteShotMentions(item, remaps, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  if (!isRecord(value)) return value;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const updated = rewriteShotMentions(item, remaps, depth + 1);
    if (updated !== item) changed = true;
    next[key] = updated;
  }
  return changed ? next : value;
}

/** 若同一画布内多个分镜表存在相同行 ID，为冲突行生成按表稳定的逻辑 ID 并同步更新画布内的镜头引用。 */
export async function normalizeCanvasArchiveShotRows(nodes: readonly unknown[]): Promise<unknown[]> {
  const counts = new Map<string, number>();
  const existingIds = new Set<string>();
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.id !== 'string' || !isRecord(node.data)) continue;
    const type = typeof node.type === 'string' ? node.type : node.data.type;
    if (type !== 'ai-shotlist' || !Array.isArray(node.data.shotlistRows)) continue;
    for (const row of node.data.shotlistRows) {
      if (!isRecord(row) || typeof row.id !== 'string' || !row.id) continue;
      counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
      existingIds.add(row.id);
    }
  }
  if (![...counts.values()].some((count) => count > 1)) return [...nodes];

  const remaps = new Map<string, string>();
  const assigned = new Set<string>(existingIds);
  const updatedNodes: unknown[] = [];
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.id !== 'string' || !isRecord(node.data)) {
      updatedNodes.push(node);
      continue;
    }
    const type = typeof node.type === 'string' ? node.type : node.data.type;
    if (type !== 'ai-shotlist' || !Array.isArray(node.data.shotlistRows)) {
      updatedNodes.push(node);
      continue;
    }
    const seenInSheet = new Map<string, number>();
    let sheetChanged = false;
    const nextRows: unknown[] = [];
    for (const row of node.data.shotlistRows) {
      if (!isRecord(row) || typeof row.id !== 'string' || !row.id || (counts.get(row.id) ?? 0) <= 1) {
        nextRows.push(row);
        continue;
      }
      const occurrence = seenInSheet.get(row.id) ?? 0;
      seenInSheet.set(row.id, occurrence + 1);
      let salt = occurrence;
      let candidate: string;
      do {
        const material = salt === 0
          ? JSON.stringify([node.id, row.id])
          : JSON.stringify([node.id, row.id, salt]);
        candidate = `shot_${(await sha256BytesHex(encoder.encode(material))).slice(0, 32)}`;
        salt += 1;
      } while (assigned.has(candidate));
      assigned.add(candidate);
      if (occurrence === 0) remaps.set(`${node.id}\0${row.id}`, candidate);
      sheetChanged = true;
      nextRows.push({ ...row, id: candidate });
    }
    updatedNodes.push(sheetChanged ? { ...node, data: { ...node.data, shotlistRows: nextRows } } : node);
  }
  return remaps.size ? updatedNodes.map((node) => rewriteShotMentions(node, remaps)) : updatedNodes;
}
