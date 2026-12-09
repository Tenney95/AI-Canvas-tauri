import { sha256BytesHex } from '../services/mediaDataUrl';
import type { ProjectArchiveBusinessV4, ProjectExchangeEntityV2, ProjectExchangeSnapshotV2 } from '../types/projectArchiveV4';
import { buildShotlistRowMentionId, parseShotlistRowMentionId } from '../types/shotlist';

/** 镜头身份以分镜表为单位映射，各画布分别处理。 */
export type ProjectArchiveShotRowIds = ReadonlyMap<string, ReadonlyMap<string, string>>;

type CanvasParts = { nodes: unknown[]; edges: unknown[]; groups: unknown[] };
type ShotTable = { id: string; rows: Array<Record<string, unknown> & { id: string }> };

const archiveAliasPrefix = 'archived-shot-';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shotTables(nodes: readonly unknown[]): ShotTable[] {
  const tables: ShotTable[] = [];
  for (const node of nodes) {
    if (!record(node) || typeof node.id !== 'string' || !record(node.data) || !Array.isArray(node.data.shotlistRows)) continue;
    const rows: unknown[] = node.data.shotlistRows;
    tables.push({ id: node.id, rows: rows.filter((row): row is ShotTable['rows'][number] => record(row) && typeof row.id === 'string') });
  }
  return tables;
}

function setRowId(ids: Map<string, Map<string, string>>, tableId: string, rowId: string, nextRowId: string): void {
  const table = ids.get(tableId) ?? new Map<string, string>();
  if (table.has(rowId)) throw new Error('同一分镜表含重复镜头身份');
  table.set(rowId, nextRowId);
  ids.set(tableId, table);
}

export function remapProjectArchiveShotReferences<T>(value: T, ids: ProjectArchiveShotRowIds): T {
  if (!ids.size) return value;
  const visit = (item: unknown, field = ''): unknown => {
    if (typeof item === 'string') return item.replace(/@\{([^:{}]+):([^}]*)\}/g, (token, referenceId: string, label: string) => {
      const original = parseShotlistRowMentionId(referenceId);
      const rowId = original && ids.get(original.nodeId)?.get(original.rowId);
      return rowId && original ? `@{${buildShotlistRowMentionId(original.nodeId, rowId)}:${label}}` : token;
    });
    if (Array.isArray(item)) return item.map((child) => visit(child, field));
    if (!record(item)) return item;
    const next = Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child, key)]));
    if (field === 'shotlistProductionSource' && typeof item.nodeId === 'string' && typeof item.rowId === 'string') {
      next.rowId = ids.get(item.nodeId)?.get(item.rowId) ?? item.rowId;
    }
    return next;
  };
  return visit(value) as T;
}

export function remapProjectArchiveCanvasShotRows<T extends CanvasParts>(canvas: T, ids: ProjectArchiveShotRowIds): T {
  if (!ids.size) return canvas;
  const next = remapProjectArchiveShotReferences(canvas, ids);
  for (const table of shotTables(next.nodes)) for (const row of table.rows) row.id = ids.get(table.id)?.get(row.id) ?? row.id;
  return next;
}

/** 比较本机分镜表与刚由这些表构造的协作快照，投影不改变镜头顺序。 */
export function projectArchiveShotRowIdsFromSnapshot(nodes: readonly unknown[], projectedNodes: readonly ProjectExchangeEntityV2[]): ProjectArchiveShotRowIds {
  const projected = new Map(projectedNodes.map((node) => [node.id, node.data.shotlistRowsIds]));
  const ids = new Map<string, Map<string, string>>();
  for (const { id, rows } of shotTables(nodes)) {
    const rowIds = projected.get(id);
    if (!Array.isArray(rowIds) || rowIds.length !== rows.length) throw new Error('本机分镜表与协作快照的镜头不一致');
    for (const [index, row] of rows.entries()) {
      const projectedId = rowIds[index];
      if (typeof projectedId !== 'string') throw new Error('协作快照中的镜头身份无效');
      if (projectedId !== row.id) setRowId(ids, id, row.id, projectedId);
    }
  }
  return ids;
}

async function archiveShotId(tableId: string, rowId: string): Promise<string> {
  return archiveAliasPrefix + await sha256BytesHex(new TextEncoder().encode(JSON.stringify([tableId, rowId])));
}

async function canvasShotRowIds(nodes: readonly unknown[], previousNodes: readonly ProjectExchangeEntityV2[]): Promise<ProjectArchiveShotRowIds> {
  const previous = new Map(previousNodes.map((node) => {
    const rows: unknown[] = Array.isArray(node.data.shotlistRowsIds) ? node.data.shotlistRowsIds : [];
    return [node.id, { ids: new Set(rows), hasAliasedRow: rows.some((id) => typeof id === 'string' && id.startsWith(archiveAliasPrefix)) }];
  }));
  const owners = new Map<string, Set<string>>();
  for (const { id, rows } of shotTables(nodes)) for (const row of rows) {
    const tables = owners.get(row.id) ?? new Set<string>();
    if (tables.has(id)) throw new Error('同一分镜表含重复镜头身份');
    tables.add(id);
    owners.set(row.id, tables);
  }
  const reserved = new Set(owners.keys());
  const ids = new Map<string, Map<string, string>>();
  for (const [rowId, tableSet] of owners) {
    const tables = [...tableSet].sort();
    const keepers = tables.filter((tableId) => previous.get(tableId)?.ids.has(rowId));
    if (keepers.length > 1) throw new Error('协作快照中的镜头归属不唯一');
    let keeper = keepers[0];
    for (const tableId of tables) {
      if (tableId === keeper) continue;
      const previousTable = previous.get(tableId);
      const alias = (keeper || previousTable?.hasAliasedRow) ? await archiveShotId(tableId, rowId) : undefined;
      if (!keeper && (!alias || !previousTable?.ids.has(alias))) {
        keeper = tableId;
        continue;
      }
      if (!alias || reserved.has(alias)) throw new Error('协作镜头身份与现有镜头冲突');
      setRowId(ids, tableId, rowId, alias);
      reserved.add(alias);
    }
  }
  return ids;
}

/** 仅调整本次归档副本，v4 和 canonical 2 接收校验沿用原有规则。 */
export async function prepareProjectArchiveShotRows(business: ProjectArchiveBusinessV4, previous?: ProjectExchangeSnapshotV2): Promise<ProjectArchiveBusinessV4> {
  const previousByCanvas = new Map<string, ProjectExchangeEntityV2[]>();
  for (const node of previous?.entities ?? []) if (node.kind === 'node' && Array.isArray(node.data.shotlistRowsIds)) {
    const group = previousByCanvas.get(node.scopeId) ?? [];
    group.push(node);
    previousByCanvas.set(node.scopeId, group);
  }
  const idsByCanvas = new Map<string, ProjectArchiveShotRowIds>();
  const canvases = [];
  for (const canvas of business.canvases) {
    const ids = await canvasShotRowIds(canvas.nodes, previousByCanvas.get(canvas.id) ?? []);
    if (ids.size) idsByCanvas.set(canvas.id, ids);
    canvases.push(remapProjectArchiveCanvasShotRows(canvas, ids));
  }
  if (!idsByCanvas.size) return business;
  const rewrite = <T>(value: T, canvasId?: string): T => {
    const ids = canvasId ? idsByCanvas.get(canvasId) : undefined;
    return ids ? remapProjectArchiveShotReferences(value, ids) : value;
  };
  const canvasByEpisode = new Map(business.episodes.map((episode) => [episode.id, episode.canvasId]));
  return { ...business, canvases, episodes: business.episodes.map((episode) => rewrite(episode, episode.canvasId)),
    contents: { project: rewrite(business.contents.project, business.project.standaloneCanvasId),
      episodes: business.contents.episodes.map((content) => rewrite(content, canvasByEpisode.get(content.episodeId))) } };
}
