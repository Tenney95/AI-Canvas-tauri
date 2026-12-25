import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import { deleteProjectAuxiliaryDomainData } from '../../src/services/indexedDbService';
import { listModelJobs, modelJob, saveModelJob } from '../../src/services/indexedDb/model3dJobs';
import { getProviderDefinition } from '../../src/services/ai/providerCatalogService';
import { corsSafeFetch } from '../../src/services/ai/httpTransport';
import { downloadModelGlb, saveDataUrlToProjectData } from '../../src/services/fileService';
import { readVerifiedProjectFile, writeImmutableProjectFile } from '../../src/services/fs/projectFiles';
import { checkModelJob, submitModelJob, loadModelJobs, adoptModelJob, dismissModelJob } from '../../src/services/ai/model3d/runtime';
import { tokenHub } from '../../src/services/ai/model3d/tokenhub';
import { meshy } from '../../src/services/ai/model3d/meshy';
import { modelImages } from '../../src/services/ai/model3d/inputs';
import { initialModelView } from '../../src/types/model3d';
import { fixture } from './model3dFixture';

vi.mock('../../src/services/ai/httpTransport', async (original) => ({
  ...await original<typeof import('../../src/services/ai/httpTransport')>(), corsSafeFetch: vi.fn(),
}));
vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(), isTauriEnv: () => true, downloadModelGlb: vi.fn(),
  saveDataUrlToProjectData: vi.fn(),
}));
vi.mock('../../src/services/fs/projectFiles', async (original) => ({
  ...await original<typeof import('../../src/services/fs/projectFiles')>(), readVerifiedProjectFile: vi.fn(),
  writeImmutableProjectFile: vi.fn(),
}));
vi.stubGlobal('indexedDB', new IDBFactory());
const state = useAppStore.getState;
const http = vi.mocked(corsSafeFetch);
const download = vi.mocked(downloadModelGlb);
const project = () => state().currentProjectId!;
const signal = () => new AbortController().signal;
const image = (size = 240) => {
  const header = new Uint8Array(24);
  header.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  for (const offset of [16, 20]) new DataView(header.buffer).setUint32(offset, size);
  return 'data:image/png;base64,' + btoa(String.fromCharCode(...header));
};
const connectionId = 'tokenhub-3d';
const remoteId = '1523957827474874368';
const result = { status: 'completed', result_credit_consumed: 12,
  data: [{ type: 'obj', url: 'https://cdn.example/m.obj' }, { type: 'glb', url: 'https://cdn.example/m.glb?secret=temporary' }] };
const input = { profileId: 'hy36-image-v1', connectionId, sourceIds: ['source'], faces: 50000 };
const submit = () => submitModelJob(project(), 'box', input, signal());
const target = { view: initialModelView(), png: image(), append: false };
const reply = (body: unknown) => new Response(JSON.stringify(body));
async function accepted() {
  http.mockResolvedValueOnce(reply({ id: remoteId, status: 'queued' }));
  return submit();
}
async function candidate() {
  const job = await accepted();
  http.mockResolvedValueOnce(reply(result));
  return checkModelJob(job, signal());
}
beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  const id = crypto.randomUUID();
  useAppStore.setState({ currentProjectId: id, projectLoadStatus: 'ready',
    saveCurrentProjectSilent: vi.fn(async () => id),
    config: { ...state().config, providers: { [connectionId]: { name: 'test', apiKey: 'secret-api-test', catalogId: connectionId } } },
    projects: [{ id, name: '模型', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id: 'box', type: 'ai-3d', position: { x: 0, y: 0 }, data: { type: 'ai-3d', label: '模型', model3dInstanceId: 'instance' } },
      { id: 'source', type: 'ai-image', position: { x: 0, y: 0 }, data: { type: 'ai-image', label: '图片', imageUrl: image() } }],
    edges: [{ id: 'edge', source: 'source', target: 'box' }] });
  download.mockResolvedValue(fixture());
  vi.mocked(saveDataUrlToProjectData).mockResolvedValue({ assetUrl: 'asset://localhost/cover.png', filePath: '/project/cover.png' });
  const files = new Map<string, Uint8Array>();
  vi.mocked(writeImmutableProjectFile).mockImplementation(async ({ reference, data }) => {
    files.set(reference.sha256, data);
    return { ...reference, created: true };
  });
  vi.mocked(readVerifiedProjectFile).mockImplementation(async ({ reference }) => files.get(reference.sha256)!);
});

describe('3D model receipts', () => {
  it('sends only the selected text, persists no prompt on the receipt and rechecks edits before binding', async () => {
    const prompt = '车顶有灯的白色小车';
    http.mockResolvedValueOnce(reply({ id: remoteId }));
    const pending = await submitModelJob(project(), 'box', { ...input, profileId: 'hy36-text-v1', prompt, sourceIds: [] }, signal());
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({ model: 'hy-3d-3.6-flash', prompt,
      generate_type: 'Geometry', face_count: 50000, face_strict_mode: true });
    expect(JSON.stringify(await listModelJobs(project()))).not.toContain(prompt);
    expect(state().nodes[0].data.prompt).toBe(prompt);
    http.mockResolvedValueOnce(reply(result));
    const ready = await checkModelJob(pending, signal());
    state().updateNodeData('box', { prompt: '自行车' });
    await expect(adoptModelJob(ready, '车', signal(), target)).rejects.toMatchObject({ name: 'AbortError' });
    expect(http).toHaveBeenCalledTimes(2);
  });
  it('uses a connected text output literally and refuses excessive input before network I/O', async () => {
    const text = { ...input, profileId: 'hy36-text-v1', sourceIds: ['source'] };
    state().updateNodeData('source', { type: 'ai-text', output: '字'.repeat(1025) });
    await expect(submitModelJob(project(), 'box', text, signal())).rejects.toThrow('字符上限');
    expect(http).not.toHaveBeenCalled();
    const prompt = '一辆测试车 @{other}';
    state().updateNodeData('source', { output: prompt });
    http.mockResolvedValueOnce(reply({ id: remoteId }));
    await submitModelJob(project(), 'box', text, signal());
    expect(JSON.parse(String(http.mock.calls[0][1]?.body)).prompt).toBe(prompt);
  });
  it('keeps texture parameters separate and refuses ambiguous GLB results', async () => {
    http.mockResolvedValueOnce(reply({ id: remoteId }));
    await submitModelJob(project(), 'box', { ...input, profileId: 'hy36-texture-v1' }, signal());
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toMatchObject({
      generate_type: 'Normal', enable_pbr: false, tex_res: '2k', tex_fmt: 'jpeg',
    });
    expect(() => tokenHub.result({ ...result, data: [...result.data, result.data[1]] }, remoteId)).toThrow();
  });
  it('submits ordered local views and only consumes the Meshy v2 task GLB', async () => {
    const provider = 'meshy-3d';
    expect(getProviderDefinition(provider)).toMatchObject({ kind: 'model3d', defaultBaseUrl: 'https://api.meshy.ai' });
    useAppStore.setState({ config: { ...state().config, providers: { [provider]: { name: 'Meshy', apiKey: 'test' } } },
      nodes: [...state().nodes, { ...state().nodes[1], id: 'front' }],
      edges: [...state().edges, { id: 'front-edge', source: 'front', target: 'box' }] });
    const multi = { ...input, connectionId: provider, profileId: 'meshy75-multi-v2', sourceIds: ['front', 'source'] };
    expect(modelImages('box')).toHaveLength(1); // the shared collector already merges identical URLs
    await expect(submitModelJob(project(), 'box', multi, signal())).rejects.toThrow('连线图片');
    await expect(submitModelJob(project(), 'box', { ...multi, sourceIds: ['front'] }, signal())).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    state().updateNodeData('front', { imageUrl: image(350) });
    const id = 'task-1';
    http.mockResolvedValueOnce(reply({ id, status: 'PENDING' }));
    const pending = await submitModelJob(project(), 'box', multi, signal());
    expect(http.mock.calls[0][0]).toBe('https://api.meshy.ai/openapi/v2/multi-image-to-3d');
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
      ai_model: 'meshy-7.5', should_remesh: true, should_texture: false, topology: 'triangle',
      target_formats: ['glb'], target_polycount: 50000, image_urls: [image(350), image()],
    });
    http.mockResolvedValueOnce(reply({ id, status: 'IN_PROGRESS' }));
    expect((await checkModelJob(pending, signal())).status).toBe('pending');
    expect(http.mock.calls[1][0]).toBe('https://api.meshy.ai/openapi/v2/tasks/task-1');
    expect(http.mock.calls[1][1]?.method).toBe('GET');
    http.mockResolvedValueOnce(reply({ id, status: 'SUCCEEDED', consumed_credits: 20, expires_at: Date.now() + 60000,
      output: { model_urls: { glb: result.data[1].url } } }));
    expect(await checkModelJob(pending, signal())).toMatchObject({ status: 'ready', credits: 20 });
    expect(download.mock.calls[0][1]).toBe(result.data[1].url);
    expect(JSON.stringify(await listModelJobs(project()))).not.toMatch(/base64|temporary/);
  });
  it('never guesses Meshy v1 results, stale files, or unrelated task IDs', () => {
    const done = { id: 'test', status: 'SUCCEEDED', model_urls: { glb: result.data[1].url } };
    expect(() => meshy.result(done, 'test')).toThrow();
    expect(() => meshy.result({ ...done, output: done }, 'another')).toThrow();
    expect(meshy.result({ ...done, expires_at: Date.now() - 1 }, 'test').status).toBe('expired');
    expect(meshy.result({ id: 'test', status: 'CANCELED' }, 'test').status).toBe('failed');
  });
  it('stores intent before sending and preserves an opaque 64-bit ID without serializing secrets or images', async () => {
    expect(getProviderDefinition(connectionId)).toMatchObject({ kind: 'model3d', allowCustomBaseUrl: false });
    http.mockImplementationOnce(async () => {
      expect((await loadModelJobs(project()))[0].status).toBe('unknown');
      return reply({ id: remoteId });
    });
    const job = await submit();
    expect(job).toMatchObject({ status: 'pending', remoteId, revision: 1 });
    const [[url, init, options]] = http.mock.calls;
    expect(url).toBe('https://tokenhub.tencentmaas.com/v1/api/3d/submit');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-api-test' });
    expect(options?.sensitive).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'hy-3d-3.6-flash', generate_type: 'Geometry',
      face_count: 50000, face_strict_mode: true, image_base64: image().split(',')[1] });
    const raw = modelJob(Object.assign({}, job, { apiKey: 'secret', body: image(), url: result.data[1].url }), project());
    expect(JSON.stringify(raw)).not.toMatch(/secret|base64|https:|project\//);
    await deleteProjectAuxiliaryDomainData(project());
    expect(await listModelJobs(project())).toHaveLength(0);
    await expect(saveModelJob({ ...job, revision: 2 })).rejects.toThrow();
  });
  it('never retries a lost POST or accepts a new paid task until the unknown outcome is reviewed', async () => {
    http.mockRejectedValueOnce(new Error('timeout'));
    const job = await submit();
    expect(job.status).toBe('unknown');
    await checkModelJob(job, signal());
    await expect(submit()).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(1);
    expect((await dismissModelJob(job)).status).toBe('dismissed');
    expect((await accepted()).status).toBe('pending');
  });
  it('only allows one competing submission and refuses stale receipt updates', async () => {
    http.mockResolvedValueOnce(reply({ id: remoteId }));
    const results = await Promise.allSettled([submit(), submit()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(http).toHaveBeenCalledTimes(1);
    const [job] = await loadModelJobs(project());
    await dismissModelJob(job);
    await expect(checkModelJob(job, signal())).rejects.toThrow();
  });
  it.each(['size', 'connection', 'faces', 'project'])('blocks invalid %s before POST', async (kind) => {
    if (kind === 'size') state().updateNodeDataTransient('source', { imageUrl: image(127) });
    if (kind === 'connection') state().config.providers[connectionId].baseUrl = 'https://other.example';
    if (kind === 'project') useAppStore.setState({ projectLoadStatus: 'loading' });
    await expect(submitModelJob(project(), 'box', { ...input, faces: kind === 'faces' ? 2 : 50000 }, signal())).rejects.toThrow();
    expect(await listModelJobs(project())).toEqual([]);
    expect(http).not.toHaveBeenCalled();
  });
  it('re-queries the original ID after download interruption with no GLB link retained', async () => {
    const job = await accepted();
    http.mockResolvedValueOnce(reply({ status: 'in_progress' })).mockResolvedValueOnce(reply(result)).mockResolvedValueOnce(reply(result));
    expect((await checkModelJob(job, signal())).status).toBe('pending');
    download.mockRejectedValueOnce(new Error('disconnected'));
    await expect(checkModelJob(job, signal())).rejects.toThrow();
    const [stored] = await loadModelJobs(project());
    expect(stored.status).toBe('downloading');
    expect(JSON.stringify(stored)).not.toContain('temporary');
    const ready = await checkModelJob(stored, signal());
    expect(ready).toMatchObject({ status: 'ready', credits: 12, triangles: 1 });
    expect(ready.candidate?.relativePath).toBe('director/library/' + ready.candidate?.sha256 + '.glb');
    expect(state().dramaAssets.cinemaModels ?? []).toHaveLength(0);
    for (const [url, init] of http.mock.calls.slice(1)) {
      expect(url.endsWith('/query')).toBe(true);
      expect(JSON.parse(String(init?.body)).id).toBe(remoteId);
    }
  });
  it('distinguishes remote error, expired tasks and incompatible local results', async () => {
    const job = await accepted();
    http.mockResolvedValueOnce(reply({ status: 'failed' }));
    expect((await checkModelJob(job, signal())).status).toBe('failed');
    const expired = await accepted();
    const old = await saveModelJob({ ...expired, revision: 2, createdAt: 0 });
    expect((await checkModelJob(old, signal())).status).toBe('expired');
    download.mockResolvedValueOnce(fixture({ animations: [{}] }));
    expect((await candidate()).status).toBe('incompatible');
    expect(writeImmutableProjectFile).not.toHaveBeenCalled();
  });
  it('adopts explicitly and only binds a live node to the newly published version', async () => {
    const ready = await candidate();
    expect(state().nodes[0].data.model3d).toBeUndefined();
    const adopted = await adoptModelJob(ready, '赛车', signal(), target);
    expect(adopted.status).toBe('applied');
    expect(state().nodes[0].data.model3d?.binding).toEqual(adopted.adopted);
    expect(state().dramaAssets.cinemaModels).toHaveLength(1);
    expect(state().history).toHaveLength(1);
    await expect(adoptModelJob(ready, '赛车', signal(), target)).rejects.toThrow();
  });
  it.each(['image', 'instance', 'node'])('prevents stale %s writes but still permits library-only recovery', async (change) => {
    const ready = await candidate();
    if (change === 'image') state().updateNodeDataTransient('source', { imageUrl: image(512) });
    if (change === 'instance') state().updateNodeDataTransient('box', { model3dInstanceId: 'other' });
    if (change === 'node') useAppStore.setState({ nodes: [] });
    await expect(adoptModelJob(ready, '赛车', signal(), target)).rejects.toThrow();
    expect((await adoptModelJob(ready, '赛车', signal())).status).toBe('published');
    expect(state().history).toHaveLength(0);
  });
  it('keeps an adopted model if its cover fails to persist', async () => {
    const ready = await candidate();
    vi.mocked(saveDataUrlToProjectData).mockResolvedValueOnce(null);
    expect((await adoptModelJob(ready, '赛车', signal(), target)).status).toBe('published');
    expect(state().dramaAssets.cinemaModels).toHaveLength(1);
    expect(state().nodes[0].data.model3d).toBeUndefined();
  });
  it('rejects malformed and unrelated response envelopes', () => {
    expect(() => tokenHub.receipt({ id: 1523957827474874368 })).toThrow();
    for (const body of [{ ...result, id: 'other' }, { ...result, data: [result.data[0]] },
      { ...result, data: [{ type: 'glb', url: 'https://127.0.0.1/model.glb' }] }]) {
      expect(() => tokenHub.result(body, remoteId)).toThrow();
    }
  });
});
