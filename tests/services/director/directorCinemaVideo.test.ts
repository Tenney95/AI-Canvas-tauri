import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { saveDataUrlToProjectData } from '../../../src/services/fileService';
import { saveCinemaVideo } from '../../../src/services/director/cinema/service';

vi.mock('../../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../../src/services/fileService')>(), saveDataUrlToProjectData: vi.fn(),
}));

const id = 'd-video', project = 'movie-video';
const sha256 = '1'.repeat(64);
const ref = { kind: 'project-file', relativePath: `director/cinema/${sha256}.json`, sha256, bytes: 512 } as const;
const get = useAppStore.getState;
const movie = () => get().nodes.find((node) => node.id === id)!.data;
const url = 'data:video/mp4;base64,AAAA';
const asset = { assetUrl: 'asset://output.mp4', filePath: '/movie/output.mp4' };

beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: project, projectLoadStatus: 'ready', projects: [{ id: project, name: '电影', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id, type: 'ai-director', position: { x: 0, y: 0 }, data: {
      type: 'ai-director', label: '导演台', directorInstanceId: 'instance', directorRuntimeKind: 'ai-cinema',
      directorCinemaScene: ref, directorCaptureUrls: ['asset://image.png'],
    } }],
  });
  vi.mocked(saveDataUrlToProjectData).mockResolvedValue(asset);
});

describe('AI 电影动画 · 输出守卫', () => {
  it('writes the movie and video source in one undo step, retaining captures and the editable shot', async () => {
    await saveCinemaVideo(id, ref, async () => url);
    expect(saveDataUrlToProjectData).toHaveBeenCalledWith(url, project, expect.stringMatching(/\.mp4$/), { throwOnError: true });
    expect(get().nodes).toHaveLength(2);
    const fields = { videoUrl: asset.assetUrl, filePath: asset.filePath };
    expect(movie()).toMatchObject({ ...fields, directorCaptureUrls: ['asset://image.png'], directorCinemaScene: ref });
    expect(get().nodes[1]).toMatchObject({ type: 'ai-video', data: { ...fields, role: 'source', status: 'success' } });
    expect(get().history).toHaveLength(1);
    expect(await get().undo()).toBe(true);
    expect(get().nodes).toHaveLength(1);
    expect(movie().videoUrl).toBeUndefined();
    expect(movie().directorCinemaScene).toEqual(ref);
    expect(await get().redo()).toBe(true);
    expect(get().nodes[1].data).toMatchObject(fields);
  });

  it.each(['previous', 'revision', 'abort', 'format', 'write', 'missing'])('rejects %s without publishing', async (change) => {
    const ctl = new AbortController();
    const render = vi.fn(async () => {
      if (change === 'abort') ctl.abort();
      if (change === 'revision') get().incrementRevision();
      return change === 'format' ? 'data:image/png;base64,AA==' : url;
    });
    if (change === 'write') vi.mocked(saveDataUrlToProjectData).mockImplementationOnce(async () => {
      useAppStore.setState({ currentProjectId: 'other' });
      return asset;
    });
    if (change === 'missing') vi.mocked(saveDataUrlToProjectData).mockResolvedValueOnce(null);
    if (change === 'previous') useAppStore.setState({
      nodes: get().nodes.map((node) => ({ ...node, data: { ...node.data, directorCinemaScene: { ...ref, sha256: '2'.repeat(64) } } })),
    });
    const exporting = saveCinemaVideo(id, ref, render, ctl.signal);
    if (change === 'format' || change === 'missing') await expect(exporting).rejects.toThrow(change === 'format' ? '格式' : '未能保存');
    else await expect(exporting).rejects.toMatchObject({ name: 'AbortError' });
    expect(render).toHaveBeenCalledTimes(change === 'previous' ? 0 : 1);
    expect(saveDataUrlToProjectData).toHaveBeenCalledTimes(['write', 'missing'].includes(change) ? 1 : 0);
    expect(get().nodes).toHaveLength(1);
    expect(movie().videoUrl).toBeUndefined();
  });
});
