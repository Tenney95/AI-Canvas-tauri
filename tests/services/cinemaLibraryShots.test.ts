import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import { readVerifiedProjectFile, writeImmutableProjectFile } from '../../src/services/fs/projectFiles';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { loadCinemaScene, saveCinemaScene } from '../../src/services/director/cinema/service';
import { switchActorModel } from '../../src/services/director/cinema/library';
import { importCinemaModel, importProjectModel } from '../../src/services/director/cinema/libraryFiles';
import { findLinkedShots, syncLinkedShots } from '../../src/services/director/cinema/libraryShots';
import { captureExchangeSnapshot, materializeExchangeSnapshot } from '../../src/services/projectTransfer/projectExchangeDomain';
import type { ProjectSaveData } from '../../src/services/storageService';

vi.mock('../../src/services/fs/projectFiles', async (original) => ({
  ...await original<typeof import('../../src/services/fs/projectFiles')>(),
  readVerifiedProjectFile: vi.fn(), writeImmutableProjectFile: vi.fn(),
}));

const state = useAppStore.getState;
const projectId = 'movie-library';
const refs = () => state().nodes.map((n) => n.data.directorCinemaScene);
const scene = cinemaExample();
const actor = scene.actors[0];
const files = new Map<string, Uint8Array>();
const controller = () => new AbortController();
const persist = vi.fn(async () => projectId);
beforeEach(() => {
  vi.resetAllMocks();
  files.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready', saveCurrentProjectSilent: persist,
    projects: [{ id: projectId, name: '电影', createdAt: 1, updatedAt: 1 }],
    nodes: ['one', 'two', 'three', 'keep'].map((id) => ({
      id, type: 'ai-director', position: { x: 12, y: 0 }, data: {
        type: 'ai-director', label: '导演台', directorInstanceId: id, directorRuntimeKind: 'ai-cinema',
      },
    })) });
  vi.mocked(writeImmutableProjectFile).mockImplementation(async ({ reference, data }) => {
    files.set(reference.sha256, data);
    return { ...reference, created: true };
  });
  vi.mocked(readVerifiedProjectFile).mockImplementation(async ({ reference }) => {
    const data = files.get(reference.sha256);
    if (!data) throw new Error('missing');
    return data;
  });
});

async function setup() {
  const first = await importCinemaModel('one', { kind: 'shape', actor }, '飞行器');
  const modelId = first.entry.id;
  const pin = { kind: 'shape' as const, modelId, revision: first.version.file.sha256 };
  const model = switchActorModel(scene, actor.id, { binding: pin, parts: actor.parts });
  for (const id of ['one', 'two', 'three', 'keep']) await saveCinemaScene(id, { ...model, title: id }, undefined);
  const next = structuredClone(actor);
  next.parts[0].pieces[0].color = '#cc8822';
  const result = await importCinemaModel('one', { kind: 'shape', actor: next }, '飞行器', modelId);
  const desired = { ...pin, revision: result.version.file.sha256 };
  const saved = await saveCinemaScene('one', switchActorModel(model, actor.id,
    { binding: desired, parts: next.parts }), refs()[0]);
  const { links } = await findLinkedShots('one', desired, controller().signal);
  return { links, desired, saved, next, model };
}

describe('project library without a director node', () => {
  it('reuses stored content and repairs a missing file without a new revision', async () => {
    useAppStore.setState({ nodes: [] });
    const context = { projectId, signal: controller().signal };
    const input = { kind: 'shape' as const, actor };
    const first = await importProjectModel(context, input, '飞行器');
    files.clear();
    const again = await importProjectModel(context, input, '飞行器');
    expect(again.duplicate).toBe(true);
    expect(again.entry.id).toBe(first.entry.id);
    expect(again.entry.versions).toHaveLength(1);
    expect(files.has(first.version.file.sha256)).toBe(true);
    expect(state().nodes).toEqual([]);
    expect(persist).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'project', 'catalog'])('does not publish over a stale %s', async (change) => {
    const job = controller();
    vi.mocked(writeImmutableProjectFile).mockImplementationOnce(async ({ reference }) => {
      if (change === 'cancel') job.abort();
      if (change === 'project') useAppStore.setState({ currentProjectId: 'other' });
      if (change === 'catalog') useAppStore.setState({ dramaAssets: { ...state().dramaAssets, cinemaModels: [] } });
      return { ...reference, created: true };
    });
    await expect(importProjectModel({ projectId, signal: job.signal }, { kind: 'shape', actor }, '模型'))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(persist).not.toHaveBeenCalled();
    expect(state().dramaAssets.cinemaModels ?? []).toEqual([]);
  });
});

describe('explicitly selected shot updates', () => {
  it('pins each shot, commits only selected replacements and undoes the batch once', async () => {
    const { links, desired, saved, next, model } = await setup();
    expect(links.map((item) => item.nodeId)).toEqual(['two', 'three', 'keep']);
    const old = refs();
    const history = vi.spyOn(state(), 'commitToHistory');
    expect(await syncLinkedShots('one', saved.reference, desired, links.slice(0, 2), controller().signal)).toBe(2);
    expect(history).toHaveBeenCalledOnce();
    const result = refs();
    expect(result[0]).toEqual(old[0]);
    expect(result[3]).toEqual(old[3]);
    for (const i of [1, 2]) {
      const before = await loadCinemaScene(projectId, old[i]!);
      expect(before.actors[0].model).toEqual(model.actors[0].model);
      const changed = await loadCinemaScene(projectId, result[i]!);
      expect(changed).toEqual({ ...before, actors: [{ ...before.actors[0], model: desired, parts: next.parts }] });
    }
    expect(await state().undo()).toBe(true);
    expect(refs()).toEqual(old);
    expect(await state().redo()).toBe(true);
    expect(refs()).toEqual(result);
  });

  it.each(['cancel', 'revision', 'project', 'instance', 'failure'])('never partially writes after %s', async (event) => {
    const { links, desired, saved } = await setup();
    const task = controller();
    const old = refs();
    vi.mocked(writeImmutableProjectFile).mockImplementationOnce(async ({ reference }) => {
      if (event === 'failure') throw new Error('disk');
      if (event === 'cancel') task.abort();
      if (event === 'revision') state().incrementRevision();
      if (event === 'project') useAppStore.setState({ currentProjectId: 'other' });
      if (event === 'instance') state().updateNodeData('three', { directorInstanceId: 'another' });
      return { ...reference, created: true };
    });
    await expect(syncLinkedShots('one', saved.reference, desired, links, task.signal)).rejects.toThrow();
    expect(refs()).toEqual(old);
  });

  it('rejects the entire selection if a sibling model is missing in one shot', async () => {
    const { desired, saved, model } = await setup();
    const broken = structuredClone(model);
    const sibling = { ...broken.actors[0], id: 'sibling',
      model: { kind: 'glb' as const, modelId: 'missing-part', revision: 'e'.repeat(64) } };
    broken.actors.push(sibling);
    await saveCinemaScene('three', broken, refs()[2]);
    const { links } = await findLinkedShots('one', desired, controller().signal);
    expect(links.some((link) => link.nodeId === 'three')).toBe(true);
    const old = refs();
    const commit = vi.spyOn(state(), 'commitToHistory');
    await expect(syncLinkedShots('one', saved.reference, desired, links, controller().signal))
      .rejects.toThrow('资产版本不存在');
    expect(commit).not.toHaveBeenCalled();
    expect(refs()).toEqual(old);
  });

  it('keeps unrelated assets when saving the new model fails', async () => {
    const previous = state().dramaAssets;
    persist.mockRejectedValueOnce(new Error('disk'));
    await expect(importCinemaModel('one', { kind: 'shape', actor }, '试验')).rejects.toThrow('保存失败');
    expect(state().dramaAssets).toEqual(previous);
  });

  it('remaps archived versions and leaves pinned shot JSON unchanged', async () => {
    await setup();
    const record: ProjectSaveData = { id: projectId, name: '电影', createdAt: 1, updatedAt: 1,
      edges: [], groups: [], nodes: state().nodes, dramaAssets: state().dramaAssets };
    const assets = [...new Map(vi.mocked(writeImmutableProjectFile).mock.calls.map(([{ reference }]) =>
      [reference.relativePath, { path: reference.relativePath, bytes: reference.bytes, sha256: reference.sha256 }])).values()];
    const captured = captureExchangeSnapshot([record], assets, null);
    const paths = new Map([...captured.files].map(([id, name]) => [id, 'archive-assets/proof/' + name]));
    const [copy] = materializeExchangeSnapshot(captured.snapshot, [], [], '副本', paths);
    const models = copy.dramaAssets?.cinemaModels;
    expect(models).toHaveLength(1);
    expect(models?.[0].versions.map((v) => v.file.relativePath)).toEqual(
      record.dramaAssets?.cinemaModels?.[0].versions.map((v) => 'archive-assets/proof/' + v.file.relativePath));
    if (!Array.isArray(copy.nodes)) throw new Error('expected imported movie nodes');
    const restored = await loadCinemaScene(projectId, copy.nodes[0].data.directorCinemaScene);
    expect(restored.actors[0].model?.revision).toBe(models?.[0].versions[1].file.sha256);
  });
});
