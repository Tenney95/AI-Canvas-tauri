/** 剪辑仓储代际与旧模型拒写门禁回归。 */
import { advanceEditorEpoch, createEditorCanvas, seedEditorRecord, storedEditorRecord } from './nativeEditorFixture';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext } from '../../src/types/project';
import type { VideoEditorProjectRecord } from '../../src/types/videoEditor';
import { VIDEO_EDITOR_SCHEMA_VERSION } from '../../src/types/videoEditor';

const holder = vi.hoisted(() => ({ database: null as IDBDatabase | null }));
vi.mock('../../src/services/indexedDb/schema', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/schema')>(),
  openDB: vi.fn(async () => holder.database!),
}));
import { openDB } from '../../src/services/indexedDb/schema';
import { assertVideoEditorProjectContext, saveVideoEditorProject, getVideoEditorProject,
  compareAndSaveVideoEditorProject } from '../../src/services/indexedDb/videoEditorRepository';

const legacyCanvasId = 'canvas::old';
const legacyContext = (): CanvasContext => ({ kind: 'canvas', schemaVersion: 2, modelGeneration: 0, runtimeEpoch: 'fixture-process',
  projectId: 'owner', projectEpoch: 2, canvasId: legacyCanvasId, episodeId: legacyCanvasId, canvasEpoch: 3, canvasRevision: 7 });
const record = (canvasId: string, nodeId = 'node'): VideoEditorProjectRecord => ({ id: `${canvasId}::${nodeId}`, projectId: canvasId, nodeId,
  schemaVersion: VIDEO_EDITOR_SCHEMA_VERSION, name: '原剪辑', tracks: [], automationRevision: 0, createdAt: 1, updatedAt: 2 });
async function put(store: string, value: unknown) {
  await new Promise<void>((resolve, reject) => {
    const tx = holder.database!.transaction(store, 'readwrite'); tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
  });
}
function readLegacyEditor(id: string) {
  return new Promise<VideoEditorProjectRecord | undefined>((resolve, reject) => {
    const request = holder.database!.transaction('videoEditorProjects').objectStore('videoEditorProjects').get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
beforeEach(async () => {
  holder.database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = new IDBFactory().open('video-context-fixture', 1);
    request.onupgradeneeded = () => {
      for (const name of ['projects', 'metadata', 'videoEditorProjects']) request.result.createObjectStore(name, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  vi.mocked(openDB).mockImplementation(async () => holder.database!);
  await put('projects', { id: 'owner', exchangeEpoch: 2 });
  await put('projects', { id: legacyCanvasId, parentId: 'owner', exchangeEpoch: 3 });
});
afterEach(() => { holder.database?.close(); vi.restoreAllMocks(); });

it('preserves literal old canvas aliases containing the separator and keeps automation CAS', async () => {
  const old = record(legacyCanvasId);
  expect(old.id).toBe('canvas::old::node');
  await put('videoEditorProjects', old);
  await expect(saveVideoEditorProject({ ...old, name: '迟到覆盖' }, legacyContext())).rejects.toThrow('画布上下文');
  expect(await getVideoEditorProject(old.id)).toBeNull();
  expect(await readLegacyEditor(old.id)).toEqual(old);
  const { projectExecutionContext: context } = await createEditorCanvas();
  const original = record(context.canvasId, 'node::old');
  await saveVideoEditorProject(original, context);
  expect(await getVideoEditorProject(original.id, context)).toEqual(original);
  const automated = { ...original, automationRevision: 1, name: '自动更新' };
  await compareAndSaveVideoEditorProject(automated, original, context);
  await expect(saveVideoEditorProject(original, context)).rejects.toThrow('MCP');
  await expect(compareAndSaveVideoEditorProject(original, original, context)).rejects.toThrow('变化');
  expect(await getVideoEditorProject(original.id)).toEqual(automated);
});

it.each(['project-model-source-freeze', 'activeDataModel', 'project-model-business-fixture'])('blocks all old editor writes when %s exists', async (id) => {
  await put('metadata', { id, value: false });
  await expect(saveVideoEditorProject(record(legacyCanvasId), legacyContext())).rejects.toThrow('画布上下文');
  await expect(compareAndSaveVideoEditorProject(record(legacyCanvasId), null, legacyContext())).rejects.toThrow('画布上下文');
  expect(await getVideoEditorProject(record(legacyCanvasId).id)).toBeNull();
  expect(await readLegacyEditor(record(legacyCanvasId).id)).toBeUndefined();
});

it('rejects an old window after same-id import changes either canvas or owner epoch', async () => {
  for (const target of ['canvas', 'owner'] as const) {
    const { projectExecutionContext: context } = await createEditorCanvas();
    const original = record(context.canvasId);
    await saveVideoEditorProject(original, context);
    await advanceEditorEpoch(context, target);
    await expect(saveVideoEditorProject({ ...original, name: '迟到覆盖' }, context)).rejects.toThrow('代际');
    await expect(getVideoEditorProject(original.id, context)).rejects.toThrow('代际');
    await expect(assertVideoEditorProjectContext(context.canvasId, context)).rejects.toThrow('代际');
    expect(await getVideoEditorProject(original.id)).toEqual(original);
  }
});

it('keeps context-free reads but refuses writes without an execution context or to future records', async () => {
  const { projectExecutionContext: context } = await createEditorCanvas();
  const current = record(context.canvasId);
  const future = { ...current, schemaVersion: VIDEO_EDITOR_SCHEMA_VERSION + 1 };
  await seedEditorRecord(context, future);
  await expect(getVideoEditorProject(future.id)).rejects.toThrow('版本无效');
  await expect(getVideoEditorProject(future.id, context)).rejects.toThrow('版本无效');
  await expect(saveVideoEditorProject(current, context)).rejects.toThrow('版本无效');
  await expect(compareAndSaveVideoEditorProject(current, null, context)).rejects.toThrow('版本无效');
  await expect(saveVideoEditorProject(future, context)).rejects.toThrow('更高版本');
  await expect(compareAndSaveVideoEditorProject(future, current, context)).rejects.toThrow('更高版本');
  await expect(saveVideoEditorProject(current)).rejects.toThrow();
  expect(await storedEditorRecord(future.id)).toEqual(future);
});

it('captures context and record before awaiting the database and never accepts a later replacement', async () => {
  const { projectExecutionContext: expected } = await createEditorCanvas();
  const input = record(expected.canvasId);
  const open = vi.spyOn(indexedDB, 'open');
  const saving = saveVideoEditorProject(input, expected);
  expect(open).not.toHaveBeenCalled();
  expected.canvasEpoch = 90; input.name = '调用后修改';
  await saving;
  expect(open).toHaveBeenCalled();
  expect((await getVideoEditorProject(input.id))?.name).toBe('原剪辑');
});
