/**
 * 剪辑工程仓储 — 单轨原生项目模型（FolderV1 + v0.11.x IDB 只读兜底）。
 *
 * 工程与视频节点是一对一：节点 ID 即定位键，独立窗口和主窗口共享同一项目仓储。
 */
import type { VideoEditorProjectRecord } from '../../types/videoEditor';
import { VIDEO_EDITOR_SCHEMA_VERSION } from '../../types/videoEditor';
import type { CanvasContext } from '../../types/project';
import { parseProjectExpectedContext } from '../projectExecutionContext';
import { isNativeCanvasId } from './nativeProjectRepository';
import { resolveProjectModel } from '../projectModelRouter';
import { prepareNativeVideoEditorRecord, restoreNativeVideoEditorRecord } from '../nativeVideoEditorMedia';
import {
  assertNativeVideoEditorContext, listNativeVideoEditorProjectsForProject,
  readNativeRetiredCanvasOwner, readNativeVideoEditorProject, writeNativeVideoEditorProject,
} from './nativeVideoEditorRepository';

const nativeEditorWrites: Map<string, Promise<unknown>> = import.meta.hot?.data.nativeEditorWrites ?? new Map();
if (import.meta.hot) import.meta.hot.data.nativeEditorWrites = nativeEditorWrites;

async function serializeNativeEditorWrite<T>(id: string, write: () => Promise<T>): Promise<T> {
  const previous = nativeEditorWrites.get(id) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(write);
  nativeEditorWrites.set(id, pending);
  try { return await pending; } finally { if (nativeEditorWrites.get(id) === pending) nativeEditorWrites.delete(id); }
}

function captureExpected(context: Readonly<CanvasContext> | undefined): CanvasContext {
  const expected = parseProjectExpectedContext(context);
  if (expected.kind !== 'canvas' || expected.modelGeneration !== 1) throw new Error('剪辑工程缺少有效的画布上下文');
  return expected;
}

async function nativeReadScope(canvasId: string): Promise<{ context?: CanvasContext; retiredOwner?: string } | null> {
  if (!isNativeCanvasId(canvasId)) return null;
  const source = await resolveProjectModel(canvasId);
  if (source.dataModel === 'native') {
    const canvas = source.aggregate.canvases.find((item) => item.id === canvasId);
    if (!canvas) throw new Error('剪辑原画布不存在');
    return {
      context: {
        kind: 'canvas',
        schemaVersion: 2,
        modelGeneration: 1,
        projectId: source.aggregate.project.id,
        projectEpoch: source.aggregate.project.epoch,
        canvasId,
        canvasEpoch: canvas.epoch,
        episodeId: canvas.episodeId,
        canvasRevision: canvas.revision,
      },
    };
  }
  const owner = await readNativeRetiredCanvasOwner(canvasId);
  if (!owner) return null;
  return { retiredOwner: owner };
}

/** 独立窗口只有持久化代际，不继承主窗口 Store 或运行时授权。文件 effect 前仍需此只读预检。 */
export async function assertVideoEditorProjectContext(
  projectId: string,
  context: Readonly<CanvasContext> | undefined,
  sessionId?: string,
): Promise<void> {
  const expected = captureExpected(context);
  if (expected.canvasId !== projectId) throw new Error('剪辑工程原画布已变化');
  await assertNativeVideoEditorContext(expected, {}, sessionId);
}

/** 由画布项目与节点推出稳定的工程 ID，避免重复开窗产生多份工程 */
export function buildVideoEditorProjectId(projectId: string, nodeId: string): string {
  return `${projectId}::${nodeId}`;
}

export async function saveVideoEditorProject(
  record: VideoEditorProjectRecord,
  context?: Readonly<CanvasContext>,
  sessionId?: string,
): Promise<void> {
  const expected = captureExpected(context);
  record = structuredClone(record);
  if (!record.id.startsWith(`${record.projectId}::`)) throw new Error('剪辑工程键与原画布不一致');
  if ((record.schemaVersion ?? 0) > VIDEO_EDITOR_SCHEMA_VERSION) throw new Error('不能保存更高版本的剪辑工程');
  await serializeNativeEditorWrite(record.id, async () => {
    const guard = () => assertVideoEditorProjectContext(record.projectId, expected, sessionId);
    const prepared = await prepareNativeVideoEditorRecord(record, guard);
    await writeNativeVideoEditorProject(prepared, expected, null, {}, sessionId);
  });
}

/** 同一事务内比较完整快照并写入，防止异步读取后覆盖人工作业。 */
export async function compareAndSaveVideoEditorProject(
  record: VideoEditorProjectRecord,
  expected: VideoEditorProjectRecord | null,
  context?: Readonly<CanvasContext>,
): Promise<VideoEditorProjectRecord> {
  const target = captureExpected(context);
  record = structuredClone(record);
  expected = structuredClone(expected);
  if (!record.id.startsWith(`${record.projectId}::`)) throw new Error('剪辑工程键与原画布不一致');
  if ((record.schemaVersion ?? 0) > VIDEO_EDITOR_SCHEMA_VERSION) throw new Error('不能保存更高版本的剪辑工程');
  return serializeNativeEditorWrite(record.id, async () => {
    const guard = () => assertVideoEditorProjectContext(record.projectId, target);
    const prepared = await prepareNativeVideoEditorRecord(record, guard);
    const prior = expected ? await prepareNativeVideoEditorRecord(expected, guard) : null;
    await writeNativeVideoEditorProject(prepared, target, { expected: prior });
    // 返回本次实际提交的快照。重新读取可能误把下一个并发写入当成本次回执。
    return prepared;
  });
}

export async function getVideoEditorProject(
  id: string,
  context?: Readonly<CanvasContext>,
  sessionId?: string,
): Promise<VideoEditorProjectRecord | null> {
  const parsed = context === undefined ? undefined : captureExpected(context);
  if (parsed && !id.startsWith(`${parsed.canvasId}::`)) throw new Error('剪辑工程键与原画布不一致');
  const canvasId = id.split('::', 1)[0];
  const scope = !parsed ? await nativeReadScope(canvasId) : null;
  if (scope?.retiredOwner) return null;
  const nativeContext = parsed ?? scope?.context;
  if (!nativeContext) return null;
  const record = await readNativeVideoEditorProject(id, nativeContext, {}, sessionId);
  return record ? restoreNativeVideoEditorRecord(record, () => assertNativeVideoEditorContext(nativeContext, {}, sessionId)) : null;
}

export async function listVideoEditorProjectsByProject(
  projectId: string,
  nativeLookup?: (owner: string, canvasId: string) => readonly VideoEditorProjectRecord[],
): Promise<VideoEditorProjectRecord[]> {
  const scope = await nativeReadScope(projectId);
  const owner = scope?.context?.projectId ?? scope?.retiredOwner;
  if (!owner) return [];
  const records = nativeLookup
    ? [...nativeLookup(owner, projectId)]
    : (await listNativeVideoEditorProjectsForProject(owner)).filter((record) => record.projectId === projectId);
  const context = scope?.context;
  if (!context) return records;
  return Promise.all(
    records
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((record) => restoreNativeVideoEditorRecord(record, () => assertNativeVideoEditorContext(context))),
  );
}
