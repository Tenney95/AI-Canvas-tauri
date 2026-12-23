import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { blobToDataUrl } from '../../../src/store/store.utils';
import { readVerifiedProjectFile, sha256Hex } from '../../../src/services/fs/projectFiles';
import { saveDataUrlToProjectData } from '../../../src/services/fileService';
import { cinemaExample } from '../../../src/services/director/cinema/blueprints';
import { cyclesError, exportCyclesFilm, previewCyclesFrame } from '../../../src/services/director/cinema/cycles';
import { __resetDirectorBlenderRuntimeServiceForTests } from '../../../src/services/director/directorBlenderRuntimeService';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke,
}));
vi.mock('../../../src/services/fs/core', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/core')>(),
  isTauriEnv: () => true, ensureProjectDataDir: async () => 'D:/project',
  getConvertFileSrc: () => () => 'asset://localhost/preview.png',
}));
vi.mock('../../../src/services/fs/projectFiles', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/projectFiles')>(), readVerifiedProjectFile: vi.fn(),
}));
vi.mock('../../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../../src/services/fileService')>(), saveDataUrlToProjectData: vi.fn(),
}));
vi.mock('../../../src/store/store.utils', async (original) => ({
  ...await original<typeof import('../../../src/store/store.utils')>(), blobToDataUrl: vi.fn(),
}));

const projectId = 'p-1', nodeId = 'director-1';
const png = 'data:image/png;base64,AA==';
const view = { scene: cinemaExample('rail'), snapshot: vi.fn(async () => JSON.stringify({ version: 1, frames: 288 })) };
const preview = (frame = 53, signal = new AbortController().signal) =>
  previewCyclesFrame(nodeId, undefined, view, frame, signal);

let onStart: (() => void) | undefined;
let returnedFrame: number;
let installation: boolean;
let slowCancel: boolean;
beforeEach(() => {
  __resetDirectorBlenderRuntimeServiceForTests();
  vi.clearAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready',
    projects: [{ id: projectId, name: '测试', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id: nodeId, type: 'ai-director', position: { x: 0, y: 0 },
      data: { label: '导演台', type: 'ai-director', directorInstanceId: 'cinema-a', directorRuntimeKind: 'ai-cinema' } }],
  });
  installation = true;
  slowCancel = false;
  returnedFrame = 53;
  onStart = undefined;
  vi.mocked(readVerifiedProjectFile).mockResolvedValue(Uint8Array.of(0));
  vi.mocked(blobToDataUrl).mockResolvedValue(png);
  let sceneId = '', sceneSha256 = '';
  invoke.mockImplementation(async (command, args) => {
    if (command === 'discover_blender_installations') return { candidates: installation
      ? [{ installationId: 'local', displayName: 'Blender', source: 'auto', versionHintIsVerified: true }] : [] };
    if (command === 'create_blender_project_grant') return { projectGrantId: 'grant' };
    if (command === 'start_blender_job') {
      ({ sceneId, sceneSha256 } = args.request);
      onStart?.();
      return { jobId: 'job', state: 'awaiting-collection' };
    }
    if (command === 'cancel_blender_job') return { jobId: 'job', state: slowCancel ? 'cancelling' : 'cancelled' };
    if (command === 'get_blender_job_status') return { jobId: 'job', state: 'cancelled' };
    if (command === 'revoke_blender_project_grant') return;
    if (command !== 'collect_blender_job_result') throw new Error(command);
    const common = { schemaVersion: 1, sceneId, sceneRevision: 1, sceneSha256, manifestRevision: 1 };
    const dir = `director/scenes/${sceneId}/results/`;
    const sha256 = 'a'.repeat(64);
    return {
      manifest: { ...common, producer: { runtime: 'blender', adapterVersion: '1.7.0', blenderVersion: '5.3.1' },
        artifacts: [{ artifactId: 'frame-a', kind: 'frame-image', mimeType: 'image/png', frame: returnedFrame,
          relativePath: dir + `frame-a-${sha256}.png`, sha256, bytes: 1 }] },
      manifestReference: { ...common, relativePath: dir + `manifest-r1-${sha256}.json`, sha256, bytes: 512 },
    };
  });
});

const commands = () => invoke.mock.calls.map(([name]) => name);
describe('AI 电影动画 · Cycles', () => {
  it('binds the exact snapshot and zero-based frame without saving or applying a shot', async () => {
    const before = useAppStore.getState().nodes;
    await expect(preview()).resolves.toBe(png);
    const request = invoke.mock.calls.find(([name]) => name === 'start_blender_job')![1].request;
    const sha = await sha256Hex(new TextEncoder().encode(request.cinemaSnapshot));
    expect(request).toMatchObject({ sceneId: 'cinema-' + sha.slice(0, 24), sceneRevision: 1, sceneSha256: sha,
      sceneSource: 'cinema-cycles', projectId, directorInstanceId: 'cinema-a', targetFrame: 53,
      operation: 'render-frame', previousManifestSha256: null });
    expect(request).not.toHaveProperty('scultaPreviewId');
    expect(useAppStore.getState().nodes).toBe(before);
    expect(saveDataUrlToProjectData).not.toHaveBeenCalled();
  });
  it('reports missing Blender before snapshotting, without a renderer fallback', async () => {
    installation = false;
    await expect(preview().catch(cyclesError)).resolves.toBe('未检测到唯一安装，请选择 Blender 应用');
    expect(view.snapshot).not.toHaveBeenCalled();
    expect(commands()).toEqual(['discover_blender_installations']);
  });
  it.each([-1, 1.5, 288])('refuses invalid frame %s before granting access', async (frame) => {
    await expect(preview(frame)).rejects.toThrow('精渲请求无效');
    expect(commands()).not.toContain('create_blender_project_grant');
  });
  it('rejects a stale frame even when the snapshot is valid', async () => {
    returnedFrame++;
    await expect(preview()).rejects.toThrow('精渲结果与当前镜头不匹配');
    expect(readVerifiedProjectFile).not.toHaveBeenCalled();
    expect(commands().at(-1)).toBe('revoke_blender_project_grant');
  });
  it.each(['cancel', 'revision'])('cancels a newly started job on %s before collecting media', async (reason) => {
    const controller = new AbortController();
    onStart = () => reason === 'cancel' ? controller.abort() : useAppStore.getState().incrementRevision();
    await expect(preview(53, controller.signal)).rejects.toMatchObject({
      name: reason === 'cancel' ? 'AbortError' : 'ProjectExecutionContextError',
    });
    expect(commands().slice(-2)).toEqual(['cancel_blender_job', 'revoke_blender_project_grant']);
    expect(commands()).not.toContain('collect_blender_job_result');
  });
  it('keeps the job locked while Cycles is still cancelling', async () => {
    const controller = new AbortController();
    slowCancel = true;
    onStart = () => controller.abort();
    await expect(preview(53, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(commands().slice(-3)).toEqual(['cancel_blender_job', 'get_blender_job_status', 'revoke_blender_project_grant']);
  });
  it('stops before launching Blender if the canvas changes while the score is mixing', async () => {
    const sha256 = 'c'.repeat(64);
    const ref = { kind: 'project-file' as const, relativePath: `director/cinema/${sha256}.json`, sha256, bytes: 12 };
    useAppStore.getState().updateNodeData(nodeId, { directorCinemaScene: ref });
    let resolve!: (buffer: AudioBuffer) => void;
    const soundtrack = new Promise<AudioBuffer>((finish) => { resolve = finish; });
    const film = exportCyclesFilm(nodeId, ref, { ...view, soundtrack }, new AbortController().signal, vi.fn());
    useAppStore.getState().incrementRevision();
    resolve({} as AudioBuffer);
    await expect(film).rejects.toThrow();
    expect(commands()).not.toContain('start_blender_job');
    expect(saveDataUrlToProjectData).not.toHaveBeenCalled();
  });
  it('hides native paths and discards a stale read', async () => {
    expect(cyclesError(new Error('C:/private/path'))).not.toContain('private');
    vi.mocked(readVerifiedProjectFile).mockImplementationOnce(async () => {
      useAppStore.getState().incrementRevision();
      return Uint8Array.of(0);
    });
    await expect(preview()).rejects.toThrow();
    expect(blobToDataUrl).not.toHaveBeenCalled();
  });
});
