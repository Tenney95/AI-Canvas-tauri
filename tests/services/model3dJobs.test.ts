import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import { deleteProjectAuxiliaryDomainData } from '../../src/services/indexedDbService';
import { listModelJobs, modelJob, saveModelJob } from '../../src/services/indexedDb/model3dJobs';
import { getProviderDefinition } from '../../src/services/ai/providerCatalogService';
import { corsSafeFetch } from '../../src/services/ai/httpTransport';
import { downloadModelGlb, saveDataUrlToProjectData } from '../../src/services/fileService';
import { readVerifiedProjectFile, sha256Hex, writeImmutableProjectFile } from '../../src/services/fs/projectFiles';
import { uploadRunningHubMedia } from '../../src/services/ai/providers/runninghubClient';
import { checkModelJob, submitModelJob, loadModelJobs, adoptModelJob, dismissModelJob, restoreModelCandidate } from '../../src/services/ai/model3d/runtime';
import { tokenHub } from '../../src/services/ai/model3d/tokenhub';
import { meshy } from '../../src/services/ai/model3d/meshy';
import { modelImages } from '../../src/services/ai/model3d/inputs';
import { reviewModelImages } from '../../src/services/ai/model3d/imageInput';
import { modelConnections, modelProfile } from '../../src/services/ai/model3d/catalog';
import { runningHub3D } from '../../src/services/ai/model3d/runninghub';
import { initialModelView } from '../../src/types/model3d';
import { closedFixture, fixture } from './model3dFixture';

vi.mock('../../src/services/ai/httpTransport', async (original) => ({
  ...await original<typeof import('../../src/services/ai/httpTransport')>(), corsSafeFetch: vi.fn(),
}));
vi.mock('../../src/services/ai/providers/runninghubClient', async (original) => ({
  ...await original<typeof import('../../src/services/ai/providers/runninghubClient')>(), uploadRunningHubMedia: vi.fn(),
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

async function pinGeometry(bytes = closedFixture()) {
  const revision = await sha256Hex(bytes);
  const binding = { modelId: 'base-model', kind: 'glb' as const, revision };
  const file = { relativePath: 'director/library/' + revision + '.glb', bytes: bytes.length, sha256: revision };
  await writeImmutableProjectFile({ projectId: project(), reference: file, data: bytes, maxBytes: bytes.length });
  useAppStore.setState({
    config: { ...state().config, providers: { ...state().config.providers, 'meshy-3d': { name: 'Meshy', apiKey: 'test' } } },
    dramaAssets: { ...state().dramaAssets, cinemaModels: [{ id: binding.modelId, name: '原件',
      versions: [{ kind: 'glb', file, addedAt: 12 }] }] },
  });
  state().updateNodeData('box', { model3d: { binding, view: initialModelView() } });
  return binding;
}

describe('standalone geometry providers', () => {
  it('sends the original GLB and exact selected indices, then appends only on adoption', async () => {
    const bytes = closedFixture();
    const binding = await pinGeometry(bytes);
    http.mockResolvedValueOnce(reply({ id: 'task-id' }));
    const mesh = { operation: 'edit' as const, binding, instruction: '车顶加高', scope: 'faces' as const, selection: [0, 3] };
    const pending = await submitModelJob(project(), 'box', { mesh, connectionId: 'meshy-3d',
      profileId: 'meshy-edit-v2', sourceIds: [] }, signal());
    expect(http.mock.calls[0][0]).toBe('https://api.meshy.ai/openapi/v2/model-edit');
    const expected = 'data:model/gltf-binary;base64,' + btoa(String.fromCharCode(...bytes));
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
      prompt: '车顶加高', model_url: expected, selection_face_indices: [0, 3],
    });
    expect(JSON.stringify(await loadModelJobs(project()))).not.toMatch(/车顶加高|selection|base64/);
    http.mockResolvedValueOnce(reply({ id: 'task-id', status: 'SUCCEEDED', output: { model_urls: { glb: result.data[1].url } } }));
    const ready = await checkModelJob(pending, signal());
    expect(state().dramaAssets.cinemaModels?.[0].versions).toHaveLength(1);
    await expect(adoptModelJob(ready, '错误', signal(), target)).rejects.toThrow();
    const adopted = await adoptModelJob(ready, '采用', signal(), { ...target, append: true });
    expect(adopted.status).toBe('applied');
    expect(adopted.adopted?.modelId).toBe(binding.modelId);
    expect(state().dramaAssets.cinemaModels?.[0].versions.map((v) => v.file.sha256))
      .toEqual([binding.revision, ready.candidate?.sha256]);
  });
  it('fails closed on empty, invalid, duplicate or stale selections before any upload', async () => {
    const binding = await pinGeometry();
    const data = { connectionId: 'meshy-3d', profileId: 'meshy-edit-v2', sourceIds: [] };
    const mesh = { operation: 'edit' as const, binding, instruction: 'x', scope: 'faces' as const, selection: [0] };
    for (const selection of [[], [-1], [0, 0], [0.5], [4]]) {
      await expect(submitModelJob(project(), 'box', { ...data, mesh: { ...mesh, selection } }, signal())).rejects.toThrow();
    }
    await expect(submitModelJob(project(), 'box', { ...data, mesh: { ...mesh, binding: { ...binding, group: '左前轮' } } }, signal())).rejects.toThrow();
    await pinGeometry(fixture());
    await expect(submitModelJob(project(), 'box', { ...data, mesh }, signal())).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    expect(await loadModelJobs(project())).toEqual([]);
  });
  it('verifies an external source by digest before submitting a Tripo model segmentation', async () => {
    const binding = await pinGeometry();
    const url = 'https://cdn.example/original.glb?temporary=sensitive';
    const data = { connectionId, profileId: 'tripo-segment-v1', sourceIds: [], mesh: { operation: 'segment' as const,
      granularity: 'fine' as const, instruction: '车轮', binding, url } };
    await expect(submitModelJob(project(), 'box', data, signal())).rejects.toThrow('摘要不符');
    expect(http).not.toHaveBeenCalled();
    download.mockResolvedValueOnce(closedFixture());
    http.mockResolvedValueOnce(reply({ id: remoteId }));
    const pending = await submitModelJob(project(), 'box', data, signal());
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
      model: 'tripo-3d-smartsegment', seg_type: 'model', input: url, hint: '车轮', granularity: 'fine',
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    });
    http.mockResolvedValueOnce(reply({ id: remoteId, status: 'completed', credits_consumed: 55,
      output: { seg_model_url: result.data[1].url, model_url: 'https://wrong.example/input.glb' } }));
    expect(await checkModelJob(pending, signal())).toMatchObject({ status: 'ready', credits: 55 });
    expect(download.mock.calls.at(-1)?.[1]).toBe(result.data[1].url);
    expect(JSON.stringify(await listModelJobs(project()))).not.toMatch(/temporary|sensitive|车轮/);
  });
  it('requeries the original TokenHub task without posting its source a second time', async () => {
    const applied = await adoptModelJob(await candidate(), '三维', signal(), target);
    http.mockResolvedValueOnce(reply(result)).mockResolvedValueOnce(reply({ id: 'second' }));
    await submitModelJob(project(), 'box', { profileId: 'tripo-segment-v1', connectionId, sourceIds: [],
      mesh: { binding: applied.adopted!, operation: 'segment', originJobId: applied.id, instruction: '', granularity: 'medium' } }, signal());
    expect(http.mock.calls.map((call) => String(call[0]).split('/').pop())).toEqual(['submit', 'query', 'query', 'submit']);
    expect(JSON.parse(String(http.mock.calls.at(-1)?.[1]?.body)).input).toBe(result.data[1].url);
  });
  it('requests untextured Tripo and Rodin geometry and only accepts their defined result fields', () => {
    const tripo = modelProfile('tripo35-text-v1'), rodin = modelProfile('rodin25-text-v1');
    const source = { images: [], prompt: '测试', faces: 50000 };
    expect(tokenHub.build(tripo, source)).toEqual({ prompt: '测试', texture: false, pbr: false, face_limit: 50000 });
    expect(tokenHub.build(rodin, source)).toMatchObject({ material: 'None', mesh_mode: 'Raw', quality_override: 50000 });
    const url = result.data[1].url;
    expect(tokenHub.result({ status: 'completed', output: { model_url: url } }, 'a', tripo)).toMatchObject({ url });
    expect(tokenHub.result({ status: 'completed', data: [{ name: 'preview.png' }, { name: 'output.glb', url }] }, 'b', rodin))
      .toMatchObject({ url });
    expect(() => tokenHub.result(result, 'c', rodin)).toThrow();
  });
});

describe('RunningHub model credentials and file delivery', () => {
  const provider = 'runninghub-credential-ai-model';
  const root = 'https://www.runninghub.ai';
  const profile = modelProfile('rh-hitem2-image-v1');
  const task = { ...input, faces: 1000000, profileId: profile.id, connectionId: provider };
  beforeEach(() => {
    useAppStore.setState({ config: { ...state().config, providers: {
      [provider]: { name: 'AI model', apiKey: 'secret-ai', baseUrl: root + '/openapi/v2' },
      'runninghub-credential-cn-workflow': { name: 'workflow', apiKey: 'secret-workflow', baseUrl: 'https://www.runninghub.cn' },
    } } });
  });
  it('only uploads the reviewed image to the selected site, never on adoption', async () => {
    expect(modelConnections(profile, state().config.providers).map((item) => item.id)).toEqual([provider]);
    state().updateNodeData('source', { imageUrl: image(512) });
    const url = 'https://upload.example/input.png?temporary=abc';
    vi.mocked(uploadRunningHubMedia).mockResolvedValue({ filename: 'img.png', url });
    http.mockResolvedValueOnce(new Response('{"code":0,"data":{"taskId":' + remoteId + '}}'));
    const submitted = await submitModelJob(project(), 'box', task, signal());
    expect(submitted.remoteId).toBe(remoteId);
    expect(vi.mocked(uploadRunningHubMedia).mock.calls[0]).toEqual([
      expect.objectContaining({ baseUrl: root, apiKey: 'secret-ai' }), image(512), 'image', expect.any(AbortSignal), { sensitive: true },
    ]);
    expect(http.mock.calls[0][0]).toBe(root + '/openapi/v2/hitem3d-v2/image-to-3d');
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
      requestType: 'mesh', resolution: '1536', imageUrl: url, face: 1000000,
    });
    const out = { taskId: remoteId, status: 'SUCCESS', results: [
      { outputType: 'png', url: 'https://cdn.example/preview.png' }, { outputType: 'glb', url: result.data[1].url },
    ] };
    http.mockResolvedValueOnce(reply(out));
    const ready = await checkModelJob(submitted, signal());
    expect(http.mock.calls[1][0]).toBe(root + '/openapi/v2/query');
    expect((await adoptModelJob(ready, 'RH', signal(), target)).status).toBe('applied');
    expect(uploadRunningHubMedia).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await loadModelJobs(project()))).not.toMatch(/secret|temporary/);
  });
  it('stops after an interrupted upload and before a paid call if the canvas changed', async () => {
    state().updateNodeData('source', { imageUrl: image(512) });
    vi.mocked(uploadRunningHubMedia).mockImplementationOnce(async () => {
      state().incrementRevision();
      return { filename: 'image', url: 'https://upload.example/i.png' };
    });
    await expect(submitModelJob(project(), 'box', task, signal())).rejects.toMatchObject({ name: 'AbortError' });
    expect(http).not.toHaveBeenCalled();
    expect(await listModelJobs(project())).toEqual([]);
  });
  it('keeps the model endpoint, explicit GLB, ID, and workflow boundaries separate', () => {
    expect(runningHub3D.build(modelProfile('rh-hy31-image-v1'), { faces: 50000, images: ['x'] }))
      .toEqual({ imageUrl: 'x', generateType: 'Geometry', faceCount: 50000 });
    const done = { taskId: remoteId, status: 'SUCCESS' };
    const file = { url: result.data[1].url, outputType: 'glb' };
    expect(() => runningHub3D.result({ ...done, results: [file] }, 'wrong')).toThrow();
    for (const results of [[file, file], [{ outputType: 'png', url: file.url }],
      [{ outputType: 'zip', url: 'https://cdn.example/m.zip' }], [{ url: 'https://cdn.example/m' }]]) {
      expect(() => runningHub3D.result({ ...done, results }, remoteId)).toThrow();
    }
    expect(runningHub3D.result({ ...done, status: 'CANCELLED' }, remoteId)).toEqual({ status: 'failed' });
  });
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
  it('resizes a local copy, requires its reviewed digest and submits only the displayed bytes', async () => {
    const original = image(5400), resized = image(5000);
    const bitmap = { width: 5400, height: 5400, close: vi.fn() };
    const drawImage = vi.fn();
    const png = Uint8Array.from(atob(resized.split(',')[1]), (c) => c.charCodeAt(0));
    const canvas = { getContext: () => ({ drawImage }), toBlob: (cb: BlobCallback) => cb(new Blob([png], { type: 'image/png' })) };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.stubGlobal('document', { createElement: () => canvas });
    try {
      state().updateNodeDataTransient('source', { imageUrl: original });
      const [preview] = await reviewModelImages(modelProfile(input.profileId), [original], signal());
      expect(preview).toMatchObject({ width: 5000, height: 5000, dataUrl: resized, resized: true });
      expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 5000, 5000);
      await expect(submit()).rejects.toThrow('参考图已变化');
      expect(http).not.toHaveBeenCalled();
      http.mockResolvedValueOnce(reply({ id: remoteId }));
      const receipt = await submitModelJob(project(), 'box', { ...input, reviewDigests: [preview.digest] }, signal());
      expect(JSON.parse(String(http.mock.calls[0][1]?.body)).image_base64).toBe(resized.split(',')[1]);
      expect(receipt).not.toHaveProperty('reviewDigests');
      expect(state().nodes[1].data.imageUrl).toBe(original);
      expect(bitmap.close).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllGlobals(); vi.stubGlobal('indexedDB', new IDBFactory()); }
  });
  it('does not post when the local bytes change after the preview', async () => {
    const [preview] = await reviewModelImages(modelProfile(input.profileId), [image()], signal());
    state().updateNodeDataTransient('source', { imageUrl: image(400) });
    await expect(submitModelJob(project(), 'box', { ...input, reviewDigests: [preview.digest] }, signal()))
      .rejects.toThrow('参考图已变化');
    expect(await loadModelJobs(project())).toEqual([]);
    expect(http).not.toHaveBeenCalled();
  });
  it('rejects oversized pixel budgets and remote references before bitmap decoding', async () => {
    const profile = modelProfile(input.profileId);
    for (const value of [image(6000), 'https://untrusted.invalid/file.png']) {
      await expect(reviewModelImages(profile, [value], signal())).rejects.toThrow('图片尺寸或格式');
    }
  });
  it.each([[401, 'failed'], [422, 'failed'], [408, 'unknown'], [409, 'unknown'], [503, 'unknown']] as const)(
    'records HTTP %i as %s without retaining a response body or replaying', async (status, expected) => {
      http.mockResolvedValueOnce(new Response('sensitive-diagnostic', { status }));
      const job = await submit();
      expect(job.status).toBe(expected);
      expect(JSON.stringify(await listModelJobs(project()))).not.toContain('sensitive-diagnostic');
      expect(http).toHaveBeenCalledTimes(1);
      if (expected === 'failed') expect((await accepted()).status).toBe('pending');
      else await expect(submit()).rejects.toThrow();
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
  it('only restores matching candidate bytes by querying the same task, keeping the original receipt on failure', async () => {
    const job = await candidate();
    http.mockClear();
    vi.mocked(writeImmutableProjectFile).mockClear();
    const changed = fixture();
    changed[changed.length - 2] ^= 1;
    download.mockResolvedValueOnce(changed);
    http.mockResolvedValueOnce(reply(result)).mockResolvedValueOnce(reply(result));
    await expect(restoreModelCandidate(job, signal())).rejects.toThrow('文件摘要');
    expect(await listModelJobs(project())).toEqual([job]);
    expect(writeImmutableProjectFile).not.toHaveBeenCalled();
    const restored = await restoreModelCandidate(job, signal());
    expect(restored).toEqual({ ...job, revision: job.revision + 1 });
    expect(writeImmutableProjectFile).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(2);
    for (const [url, init] of http.mock.calls) {
      expect(url).toBe('https://tokenhub.tencentmaas.com/v1/api/3d/query');
      expect(JSON.parse(String(init?.body)).id).toBe(remoteId);
    }
    expect(state().dramaAssets.cinemaModels).toBeUndefined();
    await expect(restoreModelCandidate(job, signal())).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(2);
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
