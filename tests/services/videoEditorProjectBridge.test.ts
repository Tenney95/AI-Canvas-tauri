import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext } from '../../src/types/project';
import type { VideoEditorProjectRecord } from '../../src/types/videoEditor';
import {
  __resetVideoEditorWindowServiceForTests, openVideoEditorWindow, requestVideoEditorProject,
  type VideoEditorWindowEnvelope,
} from '../../src/services/videoEditorWindowService';
import { assertWindowProjectCurrent, createWindowProjectCloser, loadWindowProject, persistWindowProject } from '../../src/services/videoEditorProjectBridge';

const driver = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  sent: [] as VideoEditorWindowEnvelope[],
  invoke: vi.fn(), read: vi.fn(), write: vi.fn(), check: vi.fn(), target: vi.fn(), revoke: vi.fn(),
  state: { currentProjectId: '', projectExecutionContext: null as CanvasContext | null, nodes: [
    { id: 'anchor', data: { type: 'ai-image', imageUrl: 'asset://image', label: '画面', prompt: 'private' } },
    { id: 'text', data: { type: 'text', text: 'private' } },
  ] },
  changed: () => {},
  drop: false,
}));

vi.mock('../../src/store/useAppStore', () => ({ useAppStore: {
  getState: () => driver.state,
  subscribe: (fn: () => void) => { driver.changed = fn; return () => {}; },
} }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: driver.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, fn: (event: { payload: unknown }) => void) => {
    driver.handlers.set(event, fn);
    return () => driver.handlers.delete(event);
  },
  emitTo: async (_target: string, event: string, payload: VideoEditorWindowEnvelope) => {
    driver.sent.push(payload);
    if (!driver.drop) driver.handlers.get(event)?.({ payload: structuredClone(payload) });
  },
}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: class {
    constructor(_label: string, options: { url: string }) { window.location.search = options.url.slice(options.url.indexOf('?')); }
    static async getByLabel() { return null; }
    async once(event: string, fn: () => void) { if (event === 'tauri://created') queueMicrotask(fn); }
  },
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({ readNativeOutputHistoryTarget: driver.target }));
vi.mock('../../src/services/indexedDb/nativeVideoEditorRepository', () => ({
  assertNativeVideoEditorContext: driver.check, readNativeVideoEditorProject: driver.read, writeNativeVideoEditorProject: driver.write,
  bindNativeVideoEditorSession: vi.fn(), revokeNativeVideoEditorSession: driver.revoke,
}));
vi.mock('../../src/services/fileService', () => ({
  getProjectDataDir: async () => '/project', joinPath: (...values: string[]) => values.join('/'),
  getNativeProjectOwner: () => context.projectId,
  getAssetUrlFromPath: async (path: string) => 'asset://localhost' + path,
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async () => true,
  lstat: async (path: string) => ({ isFile: path.endsWith('.png'), isDirectory: !path.endsWith('.png'), isSymlink: false }),
}));
vi.mock('../../src/services/fs/assetIndex', () => ({ getRelativeAssetPath: (path: string) => path.slice('/project/'.length) }));

const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-11111111-1111-4111-8111-111111111111',
  projectEpoch: 1, canvasId, episodeId: null, canvasEpoch: 1, canvasRevision: 1, runtimeEpoch: 'runtime' };
const id = canvasId + '::anchor';
const record: VideoEditorProjectRecord = { id, name: '工程', projectId: canvasId, nodeId: 'anchor',
  tracks: [], schemaVersion: 1, createdAt: 1, updatedAt: 2 };

beforeEach(async () => {
  vi.clearAllMocks();
  driver.drop = false;
  driver.sent.length = 0;
  driver.state.currentProjectId = canvasId;
  driver.state.projectExecutionContext = context;
  driver.read.mockResolvedValue(record);
  driver.target.mockResolvedValue({ project: { id: context.projectId, epoch: 1, storageBindings: [] },
    canvas: { id: canvasId, epoch: 1, episodeId: null } });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: driver.invoke }, location: { search: '' } });
  await openVideoEditorWindow({ instanceId: id, projectId: canvasId, nodeId: 'anchor', expectedContext: context });
});

afterEach(() => {
  __resetVideoEditorWindowServiceForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('通过固定消息取得最小快照，保存按编辑顺序比较主窗快照，不发送文件写入命令', async () => {
  const { record: loaded, images } = await loadWindowProject(canvasId);
  expect(loaded).toEqual(record);
  expect(images).toMatchObject([{ nodeId: 'anchor', label: '画面' }]);
  expect(JSON.stringify(driver.sent)).not.toContain('private');
  const next = { ...loaded, updatedAt: 3 };
  const first = persistWindowProject(next);
  next.updatedAt = 99;
  await Promise.all([first, persistWindowProject({ ...loaded, updatedAt: 4 })]);
  expect(driver.write.mock.calls.map(([value, , compare]) => [value.updatedAt, compare.expected.updatedAt])).toEqual([[3, 2], [4, 3]]);
  expect(driver.invoke.mock.calls.map(([command]) => command)).toEqual(['bind_video_editor_native_root']);
  const duplicate = driver.sent.find((message) => message.message.payload?.op === 'save')!;
  await expect(requestVideoEditorProject(id, duplicate.message.payload!)).rejects.toThrow();
  expect(driver.write).toHaveBeenCalledTimes(2);
});

it('不接受跨工程、未来版本、任意文件路径或任意 IPC 操作', async () => {
  const { version } = await requestVideoEditorProject(id, { op: 'load' });
  for (const replacement of [
    { ...record, id: canvasId + '::other', nodeId: 'other' },
    { ...record, schemaVersion: 999 },
    { ...record, automationRevision: 1, automationAnchorNodeId: 'forged' },
    { ...record, tracks: [{ id: 't', kind: 'video', name: '主轨', clips: [{
      id: 'clip', kind: 'image', fileName: 'image', sourceIn: 0, sourceOut: 3, timelineStart: 0, filePath: '/private/secret',
    }] }] },
  ]) await expect(requestVideoEditorProject(id, { op: 'save', version, record: replacement })).rejects.toThrow();
  await expect(requestVideoEditorProject(id, { op: 'project_store_read' })).rejects.toThrow();
  expect(driver.write).not.toHaveBeenCalled();
});

it('同名图片按主根、已绑定子根各自恢复，保存仅提交规范化相对引用', async () => {
  const subroot = 'r2-33333333-3333-4333-8333-333333333333';
  const target = { project: { id: context.projectId, epoch: 1, storageBindings: [{ rootRef: subroot }] },
    canvas: { id: canvasId, epoch: 1, episodeId: null } };
  driver.target.mockResolvedValue(target);
  const clip = { id: 'main', kind: 'image', fileName: 'sample.png', relativePath: 'sample.png',
    timelineStart: 0, sourceIn: 0, sourceOut: 3 };
  const tracks = [{ id: 'track', name: '画面', kind: 'video', clips: [clip, { ...clip, id: 'sub', storageRootRef: subroot }] }];
  driver.read.mockResolvedValue({ ...record, tracks });
  const { record: opened } = await loadWindowProject(canvasId);
  expect(opened.tracks[0].clips.map((item) => item.filePath)).toEqual([
    '/project/sample.png', '/project/roots/' + subroot + '/sample.png',
  ]);
  driver.target.mockClear();
  await persistWindowProject(opened);
  expect(driver.target).not.toHaveBeenCalled();
  expect(driver.write.mock.calls[0][0].tracks).toEqual(tracks);
  const outbound = driver.sent.find((message) => message.message.payload?.op === 'save');
  expect(JSON.stringify(outbound)).not.toContain('/project/');
});

it('拒绝工程外子根和路径穿越，不接受对普通工程伪造的自动化锚点', async () => {
  const { version } = await requestVideoEditorProject(id, { op: 'load' });
  const clip = { id: 'image', kind: 'image', fileName: 'sample.png', relativePath: 'sample.png',
    timelineStart: 0, sourceIn: 0, sourceOut: 3 };
  for (const patch of [{ storageRootRef: 'r2-33333333-3333-4333-8333-333333333333' }, { relativePath: '../private.png' }]) {
    const tracks = [{ id: 'track', name: '画面', kind: 'video', clips: [{ ...clip, ...patch }] }];
    await expect(requestVideoEditorProject(id, { op: 'save', version, record: { ...record, tracks } })).rejects.toThrow();
  }
  await expect(requestVideoEditorProject(id, {
    op: 'save', version, record: { ...record, automationAnchorNodeId: 'forged' },
  })).rejects.toThrow();
  expect(driver.write).not.toHaveBeenCalled();
});

it('错误会话、错误实例不触发仓储，切项目后旧窗口不能读写', async () => {
  await loadWindowProject(canvasId);
  const original = driver.sent[0];
  const send = driver.handlers.get('video-editor:message')!;
  send({ payload: { ...original, binding: { ...original.binding, sessionId: crypto.randomUUID() } } });
  send({ payload: { ...original, instanceId: canvasId + '::other' } });
  driver.state.currentProjectId = 'other';
  driver.changed();
  await expect(assertWindowProjectCurrent(canvasId)).rejects.toThrow();
  await expect(persistWindowProject(record)).rejects.toThrow();
  expect(driver.read).toHaveBeenCalledTimes(1);
  expect(driver.write).not.toHaveBeenCalled();
});

it('并发更新冲突只提示重新打开，不重发保存，也不回传内部错误', async () => {
  await loadWindowProject(canvasId);
  driver.write.mockRejectedValueOnce(new Error('private'));
  await expect(persistWindowProject(record)).rejects.toThrow('重新打开');
  expect(driver.write).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(driver.sent)).not.toContain('private');
});

it('收不到回执时有界超时，不重试', async () => {
  vi.useFakeTimers();
  driver.drop = true;
  const check = expect(assertWindowProjectCurrent(canvasId)).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(30001);
  await check;
  expect(driver.sent).toHaveLength(1);
});

it('关窗等待最后一批保存，等待期间的新编辑也必须得到回执，连点关闭只销毁一次', async () => {
  await loadWindowProject(canvasId);
  const destroy = vi.fn().mockResolvedValue(undefined);
  const close = createWindowProjectCloser(destroy);
  let releaseFirst!: () => void, releaseLast!: () => void, started!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const last = new Promise<void>(resolve => { releaseLast = resolve; });
  const lastStarted = new Promise<void>(resolve => { started = resolve; });
  driver.write.mockImplementationOnce(() => first).mockImplementationOnce(() => { started(); return last; });
  const saveOne = persistWindowProject({ ...record, updatedAt: 3 });
  const closing = close();
  const duplicate = close();
  const saveTwo = persistWindowProject({ ...record, updatedAt: 4 });
  releaseFirst();
  await lastStarted;
  expect(destroy).not.toHaveBeenCalled();
  releaseLast();
  await Promise.all([saveOne, saveTwo, closing, duplicate]);
  await close();
  expect(driver.write.mock.calls.map(([value]) => value.updatedAt)).toEqual([3, 4]);
  expect(destroy).toHaveBeenCalledOnce();
});

it('最后一笔失败时先留在窗口，再次关闭须明确确认放弃，取消后仍保留', async () => {
  await loadWindowProject(canvasId);
  const destroy = vi.fn().mockResolvedValue(undefined);
  const close = createWindowProjectCloser(destroy);
  window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  driver.write.mockRejectedValueOnce(new Error('conflict'));
  const failed = expect(persistWindowProject(record)).rejects.toThrow();
  await expect(close()).rejects.toThrow('保存失败');
  await failed;
  expect(window.confirm).not.toHaveBeenCalled();
  await close();
  expect(destroy).not.toHaveBeenCalled();
  await close();
  expect(destroy).toHaveBeenCalledOnce();
  expect(driver.write).toHaveBeenCalledOnce();
});

it('旧失败不能覆盖更新的成功回执，销毁失败后可以重新关窗', async () => {
  await loadWindowProject(canvasId);
  const destroy = vi.fn().mockRejectedValueOnce(new Error('destroy failed')).mockResolvedValue(undefined);
  const close = createWindowProjectCloser(destroy);
  window.confirm = vi.fn();
  driver.write.mockRejectedValueOnce(new Error('failure'));
  await expect(persistWindowProject(record)).rejects.toThrow();
  await expect(close()).rejects.toThrow('保存失败');
  await persistWindowProject({ ...record, updatedAt: 4 });
  await expect(close()).rejects.toThrow('destroy failed');
  await close();
  expect(destroy).toHaveBeenCalledTimes(2);
  expect(window.confirm).not.toHaveBeenCalled();
});
