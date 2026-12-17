import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { generateText } from '../../../src/services/ai/generateText';
import { isTauriEnv } from '../../../src/services/fileService';
import { startDirectorNodeOperation } from '../../../src/services/director/directorNodeOperationService';
import { checkSculta, generateScultaPreview } from '../../../src/services/director/directorScultaService';

const { check, invoke } = vi.hoisted(() => ({ check: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: (cmd: string, args: { request?: { action?: string } }) => args.request?.action === 'check'
    ? check(cmd, args) : invoke(cmd, args),
}));
vi.mock('../../../src/services/ai/generateText', () => ({ generateText: vi.fn() }));
vi.mock('../../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../../src/services/fileService')>(), isTauriEnv: vi.fn(() => true),
}));
vi.mock('../../../src/services/director/directorNodeOperationService', async (original) => ({
  ...await original<typeof import('../../../src/services/director/directorNodeOperationService')>(), startDirectorNodeOperation: vi.fn(),
}));

const nodeId = 'director-1';
const options = { nodeId, description: '带门洞的墙和圆桌', model: 'general/text', provider: 'general' };
const wall = { name: 'wall', shape: 'box', size: [6, 0.15, 3], center: [0, 2, 1.5], yaw: 45,
  cutouts: [{ size: [1, 0.3, 2.2], center: [1, 0, -0.5] }] };
const table = { name: 'table', shape: 'cylinder', size: [1, 1, 0.75], center: [0, 0, 0.375] };
const scene = { parts: [wall, table] };
const issued = { previewId: 'a'.repeat(64), pngBase64: 'iVBORw0KGgoAAAANSUhEUg==' };
const generate = (signal = new AbortController().signal) => generateScultaPreview({ ...options, signal });

beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'project-a', projectLoadStatus: 'ready',
    projects: [{ id: 'project-a', name: '项目 A', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id: nodeId, type: 'ai-director', position: { x: 0, y: 0 },
      data: { type: 'ai-director', label: '导演台', directorRuntimeKind: 'blender', directorInstanceId: 'instance-a' } }] });
  vi.mocked(isTauriEnv).mockReturnValue(true);
  vi.mocked(generateText).mockResolvedValue('```json\n' + JSON.stringify(scene) + '\n```');
  check.mockResolvedValue({ platform: 'windows-x64', status: 'ready' });
  invoke.mockResolvedValue(issued);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('Blender Sculta staging', () => {
  it('probes the local CLI without starting a model and refuses web mode', async () => {
    const status = { platform: 'windows-x64', status: 'missing' };
    check.mockResolvedValue(status);
    expect(await checkSculta()).toEqual(status);
    expect(check).toHaveBeenCalledWith('director_sculta', { request: { action: 'check' } });
    await expect(generate()).rejects.toThrow('未找到 Sculta');
    vi.mocked(isTauriEnv).mockReturnValue(false);
    expect(await checkSculta()).toMatchObject({ status: 'unsupported' });
    await expect(generate()).rejects.toThrow('桌面版');
    expect(generateText).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('sends all named parts and never edits the node before explicit import', async () => {
    const state = useAppStore.getState();
    const preview = await generate();
    expect(generateText).toHaveBeenCalledWith({ model: options.model, provider: options.provider,
      prompt: expect.stringContaining(options.description), signal: expect.any(AbortSignal) });
    expect(invoke).toHaveBeenCalledWith('director_sculta', { request: {
      action: 'generate', projectId: 'project-a', instanceId: 'instance-a', requestId: expect.stringMatching(/^[0-9a-f]{32}$/), scene,
    } });
    expect(preview).toMatchObject({ partCount: 2, imageUrl: 'data:image/png;base64,' + issued.pngBase64 });
    expect(useAppStore.getState().nodes).toBe(state.nodes);
    expect(startDirectorNodeOperation).not.toHaveBeenCalled();
    await preview.openInBlender(new AbortController().signal);
    expect(startDirectorNodeOperation).toHaveBeenCalledWith({
      nodeId, operation: 'open-editor', sceneSource: 'director-scene',
    }, { source: 'ui', projectId: 'project-a' }, expect.objectContaining({ scultaPreviewId: issued.previewId, allowSetup: true }));
    preview.discard();
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('selects only the saved Blender source when a prior manifest exists and disposes rejected imports', async () => {
    useAppStore.getState().updateNodeDataTransient(nodeId, { directorInstanceId: undefined, directorResultManifest: {
      schemaVersion: 1, sceneId: 'scene', sceneRevision: 1, sceneSha256: 'f'.repeat(64),
      manifestRevision: 1, relativePath: 'director/manifest.json', sha256: 'b'.repeat(64), bytes: 100,
    } });
    vi.mocked(startDirectorNodeOperation).mockRejectedValueOnce(new Error('saved file missing'));
    const preview = await generate();
    expect(invoke).toHaveBeenCalledWith('director_sculta', { request: expect.objectContaining({ instanceId: nodeId }) });
    await expect(preview.openInBlender(new AbortController().signal)).rejects.toThrow('saved file missing');
    expect(startDirectorNodeOperation).toHaveBeenCalledWith(expect.objectContaining({ sceneSource: 'saved-blender' }),
      expect.anything(), expect.anything());
    expect(invoke).toHaveBeenLastCalledWith('director_sculta', { request: { action: 'discard', previewId: issued.previewId } });
    preview.discard();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([
    { parts: [], script: 'load("file.glb")' }, { parts: [wall, wall] }, { parts: Array(97).fill(wall) },
    { parts: [{ ...wall, name: '../bad' }] }, { parts: [{ ...wall, path: '/tmp/a' }] },
    { parts: [{ ...wall, yaw: 361 }] }, { parts: [{ ...wall, center: [101, 0, 0] }] },
    { parts: [{ ...wall, cutouts: Array(5).fill(wall.cutouts[0]) }] },
    { parts: [{ ...wall, size: [4, -1, 2] }] }, { parts: [{ ...table, cutouts: [] }] },
  ])('rejects malformed parameters before native invocation %#', async (value) => {
    vi.mocked(generateText).mockResolvedValueOnce(JSON.stringify(value));
    await expect(generate()).rejects.toThrow('白模参数无效');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not submit an input referencing other canvas content', async () => {
    await expect(generateScultaPreview({ ...options, description: '@{other:photo}', signal: new AbortController().signal }))
      .rejects.toThrow('白模参数无效');
    expect(generateText).not.toHaveBeenCalled();
  });

  it('rejects old model output after switching runtime', async () => {
    vi.mocked(generateText).mockImplementationOnce(async () => {
      useAppStore.getState().updateNodeDataTransient(nodeId, { directorRuntimeKind: 'ai-threejs' });
      return JSON.stringify(scene);
    });
    await expect(generate()).rejects.toThrow('过期');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('cancels by original request ID, discarding even a late native reply', async () => {
    const controller = new AbortController();
    invoke.mockImplementationOnce(async () => { controller.abort(); return issued; });
    await expect(generate(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const request = invoke.mock.calls[0][1] as { request: { requestId: string } };
    expect(invoke).toHaveBeenNthCalledWith(2, 'director_sculta', { request: { action: 'cancel', requestId: request.request.requestId } });
    expect(invoke).toHaveBeenLastCalledWith('director_sculta', { request: { action: 'discard', previewId: issued.previewId } });
  });

  it.each(['project', 'instance', 'revision', 'timeout'])('rejects a preview invalidated by %s', async (change) => {
    const preview = await generate();
    if (change === 'project') useAppStore.setState({ currentProjectId: 'project-b' });
    if (change === 'instance') useAppStore.getState().updateNodeDataTransient(nodeId, { directorInstanceId: 'other' });
    if (change === 'revision') useAppStore.getState().incrementRevision();
    if (change === 'timeout') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000);
    await expect(preview.openInBlender(new AbortController().signal)).rejects.toThrow('过期');
    expect(startDirectorNodeOperation).not.toHaveBeenCalled();
    preview.discard();
    expect(invoke).toHaveBeenLastCalledWith('director_sculta', { request: { action: 'discard', previewId: issued.previewId } });
  });

  it('hides raw diagnostics and gives a retry action for incompatible installations', async () => {
    invoke.mockRejectedValueOnce('SCULTA_INCOMPATIBLE').mockRejectedValueOnce('private-path');
    await expect(generate()).rejects.toThrow('0.4.7');
    await expect(generate()).rejects.toThrow('Sculta 搭景失败');
    expect(startDirectorNodeOperation).not.toHaveBeenCalled();
  });
});
