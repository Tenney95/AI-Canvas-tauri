import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createNativeProject, saveNativeProjectView } from '../../src/services/indexedDb/nativeProjectRepository';
import { clearPersistedFolderCanvasCache, readFolderProjectSelection, rememberPersistedFolderCanvas,
  saveFolderProjectView } from '../../src/services/projectStore/folderProjectRepository';
import type { ProjectCommitBatch, ProjectReadQuery } from '../../src/services/projectStore/types';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/services/projectStore/client', async original => ({
  ...await original<typeof import('../../src/services/projectStore/client')>(),
  projectStoreRead: ipc.read, projectStoreCommit: ipc.commit,
}));
vi.mock('../../src/services/projectStore/registryCache', async original => ({
  ...await original<typeof import('../../src/services/projectStore/registryCache')>(),
  isFolderStoreEnabled: () => true, ensureFolderRegistryLoaded: async () => {},
  getActiveFolderProjectId: () => projectId, isRegisteredFolderProject: (id: string) => id === projectId,
}));

const projectId = 'p2-00000000-0000-4000-8000-000000000001';
const canvasId = 'c2-00000000-0000-4000-8000-000000000002';
const episodeId = 'e2-00000000-0000-4000-8000-000000000003';
const nonce = process.env.CANVAS_SAVE_NONCE ?? 'local-canvas-save';
const meta = { id: canvasId, projectId, episodeId, storageRootRef: 'root', epoch: 3, revisionScope: 'project' as const };
const project = { id: projectId, kind: 'series', epoch: 2, name: 'fixture', storageBindings: [] };
const episode = { id: episodeId, canvasId, revision: 4, orderRank: 0 };
const doc = (count = 2) => ({
  nodes: Array.from({ length: count }, (_, i) => ({ id: 'node-' + i, position: { x: i, y: 20 },
    data: { type: 'ai-text', prompt: 'x'.repeat(2048), nested: { label: 'original' } } })),
  edges: [{ id: 'a', source: 'node-0', target: 'node-1', data: { value: 2 } }],
  groups: [{ id: 'group', nodeIds: ['node-0', 'node-1'] }],
});
let revision: number;
let persisted: ReturnType<typeof doc>;
const input = (document = doc()) => ({ projectId, canvasId, episodeId, expectedProjectEpoch: 2,
  expectedCanvasEpoch: meta.epoch, expectedCanvasRevision: revision, document });
const lastBatch = () => ipc.commit.mock.lastCall![1] as ProjectCommitBatch;
const lastPatch = () => lastBatch().operations.find(op => op.op === 'patchCanvasGraph')!;

beforeEach(() => {
  revision = 5;
  persisted = doc();
  clearPersistedFolderCanvasCache();
  ipc.read.mockReset().mockImplementation(async (id: string, query: ProjectReadQuery) => {
    expect(id).toBe(projectId);
    switch (query.op) {
      case 'projectOverview': return { meta: { projectId, changeRevision: revision }, project, episodes: [episode],
        canvases: [{ ...meta, revision }] };
      case 'projectContent': return { projectId, revisions: { source: 1, script: 2, storyGraph: 3, assets: 4 } };
      case 'episodeContent': return { episodeId, revision: 7, storageRootRef: 'root' };
      case 'canvasFull': return { ...meta, revision, ...structuredClone(persisted) };
      default: throw new Error(query.op);
    }
  });
  ipc.commit.mockReset().mockImplementation(async (id: string, batch: ProjectCommitBatch) => {
    expect(id).toBe(projectId);
    expect(batch.expectedProjectEpoch).toBe(project.epoch);
    expect(batch.expectedCanvas).toEqual({ canvasId, expectedEpoch: meta.epoch, expectedRevision: revision });
    const change = batch.operations.find(op => op.op === 'patchCanvasGraph')!;
    expect(change.nextRevision).toBe(revision + 1);
    revision++;
    return { projectId, projectEpoch: project.epoch, changeRevision: revision, canvasRevision: revision };
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); clearPersistedFolderCanvasCache(); });

it('清单失败回执与画布身份不符时不能推进保存基线', async () => {
  const commit = ipc.commit.getMockImplementation()!;
  ipc.commit.mockImplementationOnce(async (...args) => ({
    ...await commit(...args), canvasId: 'other', canvasEpoch: meta.epoch, manifestSyncPending: true,
  }));
  await expect(saveNativeProjectView(input())).rejects.toThrow('canvas-version-conflict');
});

it('画布已提交但清单同步失败时保留新版本，老版本重试仍被拒绝', async () => {
  const commit = ipc.commit.getMockImplementation()!;
  ipc.commit.mockImplementationOnce(async (...args) => ({ ...await commit(...args), canvasId, canvasEpoch: meta.epoch, manifestSyncPending: true }));
  const original = input();
  const saved = await saveNativeProjectView(original);
  expect(saved).toMatchObject({ manifestSyncPending: true, canvas: { revision: 6 } });
  await expect(saveNativeProjectView(original)).rejects.toThrow('canvas-version-conflict');
  const next = doc();
  next.nodes[0].data.nested.label = '清单失败后继续编辑';
  const retry = await saveNativeProjectView({ ...input(next), expectedCanvasRevision: saved.canvas.revision });
  expect(retry.manifestSyncPending).toBeUndefined();
  expect(retry.canvas.revision).toBe(7);
  expect(lastPatch().upsertedNodes?.map(n => n.id)).toEqual(['node-0']);
  expect(ipc.commit).toHaveBeenCalledTimes(2);
});

function countClonedNodes(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if ('id' in value && typeof value.id === 'string' && value.id.startsWith('node-')) return 1;
  return Object.values(value).reduce<number>((sum, item) => sum + countClonedNodes(item), 0);
}

it('AC-1 AC-8 saves one edit on 600 nodes without cloning the rest or reading the full graph', async () => {
  const graph = doc(600);
  rememberPersistedFolderCanvas(projectId, { ...meta, revision, ...structuredClone(graph) });
  const clone = vi.spyOn(globalThis, 'structuredClone');
  const samples = [];
  for (let step = 0; step < 7; step++) {
    graph.nodes[321].data.nested.label = nonce + '-' + step;
    clone.mockClear();
    const start = performance.now();
    const saved = await saveNativeProjectView(input(graph));
    const elapsed = performance.now() - start;
    const cloned = clone.mock.calls.reduce((sum, [arg]) => sum + countClonedNodes(arg), 0);
    const patch = lastPatch();
    expect(saved.canvas.revision).toBe(revision);
    expect(patch.nodeOrderJson).toBeUndefined();
    expect(patch.upsertedEdges).toBeUndefined();
    expect(patch.upsertedGroups).toBeUndefined();
    expect(patch.upsertedNodes).toHaveLength(1);
    const label = JSON.parse(patch.upsertedNodes![0].payloadJson).data.nested.label;
    expect(label).toBe(graph.nodes[321].data.nested.label);
    samples.push({ cloned, upserts: patch.upsertedNodes!.length, label, ms: +elapsed.toFixed(3) });
  }
  console.info('CANVAS_SAVE', JSON.stringify({ nodes: graph.nodes.length, reads: ipc.read.mock.calls.length,
    commits: ipc.commit.mock.calls.length, medianMs: samples.map(row => row.ms).sort((a, b) => a - b)[3], samples }));
  expect(samples.map(row => row.cloned)).toEqual(Array(7).fill(1));
  expect(ipc.read.mock.calls.map(call => call[1].op)).toEqual(Array(7).fill('projectOverview'));
  expect(ipc.commit).toHaveBeenCalledTimes(7);
});

it.each(['router', 'folder'])('AC-2 %s snapshots the graph, shared and episode edits before the first await', async route => {
  rememberPersistedFolderCanvas(projectId, { ...meta, revision, ...persisted });
  const draft = { ...input(), shared: { expectedRevisions: { script: 2 }, patch: { script: 'before' } },
    episode: { expectedEpisodeRevision: 4, expectedContentRevision: 7, patch: { outline: 'before' } }, allowReconnect: true };
  const options = { allowReconnect: true };
  draft.document.nodes[1].data.nested.label = nonce;
  const pending = route === 'router' ? saveNativeProjectView(draft, options) : saveFolderProjectView(draft);
  draft.document.nodes[1].data.nested.label = 'later';
  draft.document.nodes[0].data.nested.label = 'later';
  draft.document.edges[0].data.value = 9;
  draft.document.groups[0].nodeIds.push('new');
  draft.shared.patch.script = draft.episode.patch.outline = 'later';
  draft.expectedCanvasRevision++;
  draft.allowReconnect = options.allowReconnect = false;
  const saved = await pending;
  expect(saved.canvas).toMatchObject({ ...doc(), nodes: [{ data: { nested: { label: 'original' } } }, { data: { nested: { label: nonce } } }] });
  expect(saved.content?.script).toBe('before');
  expect(saved.episodeContent?.outline).toBe('before');
  expect(JSON.parse(lastPatch().upsertedNodes![0].payloadJson).data.nested.label).toBe(nonce);
  expect(ipc.commit.mock.lastCall![2]).toMatchObject({ allowReconnect: true });
});

it('AC-2 detects in-place edits on both a loaded canvas and a prior save result', async () => {
  const opened = (await readFolderProjectSelection(projectId, canvasId))!.canvas!;
  const graph = opened as unknown as ReturnType<typeof doc>;
  graph.nodes[0].data.nested.label = 'first';
  const saved = await saveNativeProjectView(input({ nodes: graph.nodes, edges: graph.edges, groups: graph.groups }));
  expect(lastPatch().upsertedNodes?.map(row => row.id)).toEqual(['node-0']);
  const edited = saved.canvas as unknown as ReturnType<typeof doc>;
  edited.nodes[0].data.nested.label = nonce;
  edited.groups[0].nodeIds.reverse();
  edited.edges = [];
  await saveNativeProjectView(input({ nodes: edited.nodes, edges: edited.edges, groups: edited.groups }));
  expect(lastPatch().upsertedNodes?.map(row => row.id)).toEqual(['node-0']);
  expect(lastPatch().deletedEdgeIds).toEqual(['a']);
  expect(lastPatch().upsertedGroups?.map(row => row.id)).toEqual(['group']);
  expect(graph.nodes[0].data.nested.label).toBe('first');
});

it('AC-2 never advances the baseline on rejection, keeps version guards and handles missing or stale cache', async () => {
  rememberPersistedFolderCanvas(projectId, { ...meta, revision, ...persisted });
  const draft = input();
  draft.document.nodes[0].position.x = 9;
  ipc.commit.mockRejectedValueOnce(new Error('write refused'));
  await expect(saveNativeProjectView(draft)).rejects.toThrow('write refused');
  const attempted = lastPatch();
  await saveNativeProjectView(draft);
  expect(lastPatch()).toEqual(attempted);
  await expect(saveNativeProjectView(draft)).rejects.toThrow('canvas-version-conflict');
  await expect(saveNativeProjectView({ ...input(), expectedProjectEpoch: 8 })).rejects.toThrow('project-version-conflict');
  expect(ipc.commit).toHaveBeenCalledTimes(2);
  revision++;
  await saveNativeProjectView(input());
  expect(lastPatch().replaceAll).toBe(true);
  clearPersistedFolderCanvasCache();
  await saveNativeProjectView(input());
  expect(lastPatch().replaceAll).toBe(true);
  expect(ipc.read.mock.calls.some(call => call[1].op === 'canvasFull')).toBe(false);
});

it('AC-2 validates the wrapper, rejects non-cloneable rows and preserves explicit keys', async () => {
  rememberPersistedFolderCanvas(projectId, { ...meta, revision, ...persisted });
  const draft = input();
  await expect(saveNativeProjectView({ ...draft, document: Object.assign(doc(), { extra: 1 }) })).rejects.toThrow('invalid-identity');
  Object.assign(draft.document.nodes[1].data, { custom: () => false });
  await expect(saveNativeProjectView(draft)).rejects.toThrow();
  expect(ipc.commit).not.toHaveBeenCalled();
  const graph = doc();
  Object.assign(graph.nodes[1].data, { explicit: undefined });
  const saved = await saveNativeProjectView(input(graph));
  expect(Object.hasOwn((saved.canvas.nodes[1] as { data: object }).data, 'explicit')).toBe(true);
  const removed = await saveNativeProjectView(input());
  expect(Object.hasOwn((removed.canvas.nodes[1] as { data: object }).data, 'explicit')).toBe(false);
  expect(Object.hasOwn(graph.nodes[1].data, 'explicit')).toBe(true);
});

it('AC-2 rejects an incomplete graph instead of replacing persisted rows with an empty collection', async () => {
  const draft = input();
  Reflect.deleteProperty(draft.document, 'nodes');
  await expect(saveNativeProjectView(draft)).rejects.toThrow('invalid-identity');
  expect(ipc.commit).not.toHaveBeenCalled();
});

it('AC-2 keeps the injected IndexedDB route independent of folder sessions', async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const factory = new IDBFactory();
  const { project, canvas } = await createNativeProject({ name: 'legacy' }, { factory });
  const graph = doc(0);
  graph.edges = []; graph.groups = [];
  const pending = saveNativeProjectView({ projectId: project.id, expectedProjectEpoch: project.epoch,
    canvasId: canvas!.id, episodeId: null, expectedCanvasEpoch: canvas!.epoch,
    expectedCanvasRevision: canvas!.revision, document: graph }, { factory });
  graph.nodes.push(doc().nodes[0]);
  expect((await pending).canvas.nodes).toEqual([]);
  expect(ipc.read).not.toHaveBeenCalled();
  expect(ipc.commit).not.toHaveBeenCalled();
});
