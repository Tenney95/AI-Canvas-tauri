import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { prepareDuplicateNodeData } from '../../../src/store/nodes/nodeLifecycle';
import type { ProjectExchangeState } from '../../../src/types/projectExchange';
import type { ProjectSaveData } from '../../../src/services/storageService';
import { readVerifiedProjectFile, writeImmutableProjectFile } from '../../../src/services/fs/projectFiles';
import { saveDataUrlToProjectData } from '../../../src/services/fileService';
import { deriveLegacyExchangeIdentity } from '../../../src/services/projectTransfer/projectExchangeV2Domain';
import { captureExchangeSnapshot, materializeExchangeSnapshot } from '../../../src/services/projectTransfer/projectExchangeDomain';
import { buildProjectMergePlan, resolveProjectMerge } from '../../../src/services/projectTransfer/projectMergeService';
import { buildProjectMergePlanV2, resolveProjectMergeV2 } from '../../../src/services/projectTransfer/projectMergeV2Service';
import { cinemaHost } from '../../../src/services/director/directorShotService';
import { openDirectorRuntime } from '../../../src/services/director/directorRuntimeRegistry';
import { cinemaExample } from '../../../src/services/director/cinema/blueprints';
import { loadCinemaScene, saveCinemaFrame, saveCinemaScene } from '../../../src/services/director/cinema/service';

vi.mock('../../../src/services/fs/projectFiles', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/projectFiles')>(),
  readVerifiedProjectFile: vi.fn(), writeImmutableProjectFile: vi.fn(),
}));
vi.mock('../../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../../src/services/fileService')>(), saveDataUrlToProjectData: vi.fn(),
}));

const id = 'd-cinema1', projectId = 'movie-a', instanceId = 'original';
const old = { kind: 'project-file', relativePath: `director/previs/${'a'.repeat(64)}.json`, sha256: 'a'.repeat(64), bytes: 512 } as const;
const state = useAppStore.getState;
const data = () => state().nodes.find((n) => n.id === id)!.data;

beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready',
    projects: [{ id: projectId, name: '电影', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id, type: 'ai-director', position: { x: 12, y: 0 }, data: {
      type: 'ai-director', label: '导演台', directorInstanceId: instanceId, directorRuntimeKind: 'ai-cinema', directorPrevisScene: old,
    } }] });
  vi.mocked(writeImmutableProjectFile).mockImplementation(async ({ reference }) => ({ ...reference, created: true }));
  vi.mocked(readVerifiedProjectFile).mockImplementation(async ({ reference }) => {
    const entry = vi.mocked(writeImmutableProjectFile).mock.calls.find(([item]) => item.reference.sha256 === reference.sha256)?.[0];
    if (!entry) throw new Error('missing');
    return entry.data;
  });
  vi.mocked(saveDataUrlToProjectData).mockResolvedValue({ assetUrl: 'asset://f.png', filePath: '/mock/f.png' });
});

describe('AI 电影动画 · 工程和回填', () => {
  it('routes opens to the mounted editor only and ignores a stale unmount', async () => {
    const stale = vi.fn(), current = vi.fn();
    const off = cinemaHost.subscribe(instanceId, stale);
    const close = cinemaHost.subscribe(instanceId, current);
    off();
    await openDirectorRuntime('ai-cinema', { instanceId, theme: 'dark' });
    expect(stale).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
    close();
    await expect(openDirectorRuntime('ai-cinema', { instanceId, theme: 'dark' })).rejects.toThrow('主窗口');
  });

  it('persists only a verified relative reference, undoes changes and forks instance identity on copy', async () => {
    const { reference, scene } = await saveCinemaScene(id, cinemaExample(), undefined);
    expect(reference).toEqual({ kind: 'project-file', relativePath: `director/cinema/${reference.sha256}.json`,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/), bytes: expect.any(Number) });
    expect(data().directorCinemaScene).toEqual(reference);
    expect(data().directorPrevisScene).toEqual(old);
    expect(await loadCinemaScene(projectId, reference)).toEqual(scene);
    const clone = prepareDuplicateNodeData(data(), 'ai-director', 'copy', true);
    expect(clone.directorInstanceId).toBe('copy');
    expect(clone.directorCinemaScene).toEqual(reference);
    expect(clone.directorCinemaScene).not.toBe(data().directorCinemaScene);
    expect(prepareDuplicateNodeData(data(), 'ai-director', 'blank', false).directorCinemaScene).toBeUndefined();
    const next = await saveCinemaScene(id, cinemaExample('rail'), reference);
    expect(await state().undo()).toBe(true);
    expect(data().directorCinemaScene).toEqual(reference);
    expect(await state().redo()).toBe(true);
    expect(data().directorCinemaScene).toEqual(next.reference);
    await expect(loadCinemaScene(projectId, old)).rejects.toThrow('摘要');
    await expect(loadCinemaScene(projectId, { ...reference, relativePath: '../secret' })).rejects.toThrow();
    await expect(saveCinemaScene(id, cinemaExample(), reference)).rejects.toMatchObject({ name: 'AbortError' });
    expect(writeImmutableProjectFile).toHaveBeenCalledTimes(2);
  });

  it.each(['cancel', 'project', 'instance', 'runtime', 'undo', 'revision'])('rejects a late asset after %s', async (change) => {
    const control = new AbortController();
    vi.mocked(writeImmutableProjectFile).mockImplementationOnce(async ({ reference }) => {
      if (change === 'cancel') control.abort();
      if (change === 'project') useAppStore.setState({ currentProjectId: 'other' });
      if (change === 'instance') state().updateNodeDataTransient(id, { directorInstanceId: 'new' });
      if (change === 'runtime') state().updateNodeDataTransient(id, { directorRuntimeKind: 'ai-threejs' });
      if (change === 'undo') state().updateNodeDataTransient(id, { directorCinemaScene: old });
      if (change === 'revision') state().incrementRevision();
      return { ...reference, created: true };
    });
    await expect(saveCinemaScene(id, cinemaExample(), undefined, control.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(data().directorCinemaScene).toEqual(change === 'undo' ? old : undefined);
    expect(data().directorPrevisScene).toEqual(old);
  });

  it('syncs a clean frame only if it still belongs to this project and movie', async () => {
    const { reference } = await saveCinemaScene(id, cinemaExample(), undefined);
    await expect(saveCinemaFrame(id, reference, async () => 'https://invalid.example')).rejects.toThrow('格式');
    expect(saveDataUrlToProjectData).not.toHaveBeenCalled();
    await saveCinemaFrame(id, reference, async () => 'data:image/png;base64,AA==');
    expect(data().directorCaptureUrls).toEqual(['asset://f.png']);
    expect(data().directorCinemaScene).toEqual(reference);
    expect(data().directorPrevisScene).toEqual(old);
    await expect(saveCinemaFrame(id, reference, async () => {
      state().incrementRevision();
      return 'data:image/png;base64,AA==';
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(saveDataUrlToProjectData).toHaveBeenCalledOnce();
  });

  it('keeps the chosen movie and output atomic through both exchange formats', async () => {
    const a = await saveCinemaScene(id, cinemaExample(), undefined);
    const b = await saveCinemaScene(id, cinemaExample('rail'), a.reference);
    const record = (ref: typeof a.reference, x: number): ProjectSaveData => ({
      id: projectId, name: '电影', createdAt: 1, updatedAt: 1, edges: [], groups: [],
      nodes: [{ id, type: 'ai-director', position: { x, y: 0 },
        data: { type: 'ai-director', directorRuntimeKind: 'ai-cinema', directorCinemaScene: ref, directorPrevisScene: old } }],
    });
    const assets = [a.reference, b.reference, old].map(({ relativePath: path, bytes, sha256 }) => ({ path, bytes, sha256 }));
    const { snapshot: base, identities, files } = captureExchangeSnapshot([record(a.reference, 0)], assets, null);
    const prior: ProjectExchangeState = { ownerId: projectId, rootProjectId: projectId, lineageId: base.lineageId,
      headRevisionId: '1'.repeat(64), stateVersion: 1, identities };
    const local = captureExchangeSnapshot([record(a.reference, 111)], assets, prior, base).snapshot;
    const incoming = captureExchangeSnapshot([record(b.reference, 0)], assets, prior, base).snapshot;
    const v1 = buildProjectMergePlan(base, local, incoming);
    await expect(buildProjectMergePlanV2(base, local, incoming)).rejects.toThrow('LEGACY_PROJECTION_REQUIRES_REVIEW');
    const rootRef = await deriveLegacyExchangeIdentity(base.lineageId, base.rootProjectId, 'root');
    const proof = { roots: [{ scopeId: base.rootProjectId, rootRef }],
      files: [...files].map(([fileId, relativePath]) => ({ fileId, rootRef, relativePath })) };
    const v2 = await buildProjectMergePlanV2(base, local, incoming, { base: proof, local: proof, incoming: proof });
    for (const plan of [v1, v2]) {
      expect(plan.changes).toContainEqual(expect.objectContaining({ field: 'data.媒体产物', automatic: 'incoming' }));
    }
    const merged = resolveProjectMerge(v1, {});
    const incomingData = incoming.entities.find((entity) => entity.kind === 'node')!.data.data;
    for (const result of [merged, resolveProjectMergeV2(v2, {})]) {
      const node = result.entities.find((item) => item.kind === 'node');
      expect(node?.data).toMatchObject({ position: { x: 111, y: 0 }, data: incomingData });
    }
    const [restored] = materializeExchangeSnapshot(merged, [], [], '副本', files);
    if (!Array.isArray(restored.nodes)) throw new Error('missing restored nodes');
    expect(restored.nodes[0].data).toMatchObject({ directorCinemaScene: b.reference, directorPrevisScene: old });
    for (const publication of ['archive-assets/run-root-0', 'imports/run']) {
      const paths = new Map([...files].map(([key, path]) => [key, `${publication}/${publication === 'imports/run' ? key + '/' + path.split('/').pop() : path}`]));
      const [copy] = materializeExchangeSnapshot(merged, [], [], '副本', paths);
      if (!Array.isArray(copy.nodes)) throw new Error('missing imported nodes');
      const ref = copy.nodes[0].data as ReturnType<typeof data>;
      expect(await loadCinemaScene(projectId, ref.directorCinemaScene!)).toEqual(b.scene);
    }
  });
});
