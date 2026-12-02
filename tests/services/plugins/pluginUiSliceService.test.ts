import { beforeEach, expect, it, vi } from 'vitest';
import type { PluginInvocationResources } from '../../../src/types/plugin';
import type { PluginResourceReadContext } from '../../../src/services/plugins/pluginResourceService';
import { bindUiSliceGenerationTarget, UI_SLICE_PLUGIN_ID } from '../../../src/services/plugins/pluginUiSliceService';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), owner: vi.fn(), directory: vi.fn(), source: vi.fn(), save: vi.fn(), capture: vi.fn(), trash: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => true }));
vi.mock('../../../src/services/fileService', () => ({
  getNativeProjectOwner: mocks.owner, getProjectDataDir: mocks.directory, saveDataUrlToProjectData: mocks.save,
  stageProjectTrashPath: mocks.trash, joinPath: (...parts: string[]) => parts.join('/'),
}));
vi.mock('../../../src/services/plugins/pluginResourceService', () => ({ resolvePluginUiSliceSource: mocks.source }));
vi.mock('../../../src/services/ai/nativeMedia/nativeMediaLocalResult', () => ({ captureNativeMediaLocalResult: mocks.capture }));

const nativeOwner = 'p2-11111111-1111-4111-8111-111111111111';
const nativeCanvas = 'c2-22222222-2222-4222-8222-222222222222';
const legacyCanvas = 'legacy-episode';
const root = 'D:/projects/fixture';
const sourceFile = `${root}/source.png`;
const snapshot = { sourceSha256: 'a'.repeat(64), width: 200, height: 200, verifiedColorInterpretations: new Set([false]) };
const resources: PluginInvocationResources = { self: [], incoming: [], package: [], derived: [], inputs: {} };
const rawSha = 'b'.repeat(64), placedSha = 'c'.repeat(64);
const rawFile = { relativePath: `media/${rawSha}.png`, sha256: rawSha, bytes: 501 };
const placedFile = { relativePath: `media/${placedSha}.png`, sha256: placedSha, bytes: 911 };
const prepared = { width: 768, height: 768, targetWidth: 20, targetHeight: 30,
  previewPngBase64: 'AA==', placement: { algorithm: 'selection-v1' } };
const storage = { root, async assertRoot() {
  if (await mocks.directory() !== root) throw new Error('切图素材目录归属未能确认');
} };

function bind(native: boolean) {
  const canvasId = native ? nativeCanvas : legacyCanvas;
  const context: PluginResourceReadContext = {
    pluginId: UI_SLICE_PLUGIN_ID, sourceDigest: 'd'.repeat(64), revisionDigest: 'e'.repeat(64), invocationId: 'fixture',
    projectId: canvasId, nodeId: 'source-node', baseRevision: 1, permissions: ['files.connected.read', 'files.output.create'],
    expectedContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: native ? 1 : 0,
      projectId: native ? nativeOwner : 'legacy-series', projectEpoch: 1, episodeId: 'episode', canvasId, canvasEpoch: 1, canvasRevision: 1 },
    state: { currentProjectId: canvasId, nodes: [], edges: [], getCurrentRevision: () => 1 },
  };
  return bindUiSliceGenerationTarget(context, resources, snapshot, { label: '按钮', rect: { x0: 1, y0: 2, x1: 21, y1: 32 }, rings: [] },
    'subject', false, true);
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.owner.mockImplementation((canvasId: string) => canvasId === nativeCanvas ? nativeOwner : undefined);
  mocks.directory.mockResolvedValue(root);
  mocks.source.mockResolvedValue(sourceFile);
});

it('原生作品的原位成品写入已登记的作品根，不把画布 ID 交给原生写入', async () => {
  mocks.invoke.mockResolvedValueOnce({ ...prepared, file: placedFile });
  await expect(bind(true).prepare(rawFile, storage, new AbortController().signal, () => {})).resolves.toEqual({ ...prepared, file: placedFile });
  expect(mocks.directory).toHaveBeenCalledTimes(2);
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('execute_plugin_host_effect', expect.objectContaining({
    effect: { type: 'image.uiSlice.prepareGeneration', expectedRoot: root, request: expect.objectContaining({ projectId: nativeOwner,
      sourcePath: sourceFile, generatedPath: `${root}/${rawFile.relativePath}`, outputSha256: rawSha }) },
  }));
  expect(mocks.save).not.toHaveBeenCalled();
});

it('旧分集走自身目录的只新建保存，校验成品摘要且不把完整 PNG 传给插件', async () => {
  const frozen = { ...placedFile, relativePath: `imports/retained-${placedSha}/${placedSha}.png` };
  const filePath = `${root}/slice.png`;
  mocks.invoke.mockResolvedValue({ ...prepared, pngBase64: 'AQ==', pngSha256: placedSha });
  mocks.save.mockImplementation(async (_data, _canvas, _name, options) => {
    await options.assertCurrent();
    return { filePath };
  });
  mocks.capture.mockResolvedValueOnce(frozen).mockResolvedValueOnce({ ...rawFile });

  const target = bind(false);
  await expect(target.prepare(rawFile, storage, new AbortController().signal, () => {})).resolves.toEqual({ ...prepared, file: frozen });
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('execute_plugin_host_effect', expect.objectContaining({
    effect: { type: 'image.uiSlice.prepareGeneration', expectedRoot: root, legacyOutput: true, request: expect.objectContaining({ projectId: legacyCanvas }) },
  }));
  expect(mocks.save).toHaveBeenCalledWith('data:image/png;base64,AQ==', legacyCanvas, expect.stringMatching(/\.png$/),
    expect.objectContaining({ deduplicateByContent: true, throwOnError: true }));
  expect(mocks.capture).toHaveBeenCalledExactlyOnceWith(legacyCanvas, filePath);
  await expect(target.prepare(rawFile, storage, new AbortController().signal, () => {})).rejects.toThrow('原位成品保存后内容已变化');
});

it('原生作品归属缺失或变化时不回退到旧项目存储', async () => {
  mocks.owner.mockReturnValueOnce(undefined);
  expect(() => bind(true)).toThrow('切图素材目录归属未能确认');
  const target = bind(true);
  mocks.owner.mockReturnValue(undefined);
  await expect(target.prepare(rawFile, storage, new AbortController().signal, () => {})).rejects.toThrow('切图素材目录归属未能确认');
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

it.each([true, false])('废弃发生目录重定向后的成品回执（原生=%s）', async (native) => {
  mocks.invoke.mockImplementationOnce(async () => {
    mocks.directory.mockResolvedValue('E:/moved/fixture');
    return native ? { ...prepared, file: placedFile } : { ...prepared, pngBase64: 'AQ==', pngSha256: placedSha };
  });
  await expect(bind(native).prepare(rawFile, storage, new AbortController().signal, () => {})).rejects.toThrow('切图素材目录归属未能确认');
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.capture).not.toHaveBeenCalled();
});

it('目录在对齐前已变化时，不调用原生生成成品', async () => {
  mocks.directory.mockResolvedValue('E:/moved/fixture');
  await expect(bind(true).prepare(rawFile, storage, new AbortController().signal, () => {})).rejects.toThrow('切图素材目录归属未能确认');
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it('原件解析期间取消，不调用原生处理也不遗留取消标记', async () => {
  const controller = new AbortController();
  mocks.source.mockImplementationOnce(async () => {
    controller.abort(new Error('窗口已关闭'));
    return sourceFile;
  });
  await expect(bind(false).prepare(rawFile, storage, controller.signal, () => {})).rejects.toThrow('窗口已关闭');
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it('原生对齐期间取消只取消当前请求，不应用迟到的 PNG', async () => {
  const controller = new AbortController();
  mocks.invoke.mockImplementationOnce(async () => {
    controller.abort(new Error('窗口已关闭'));
    return { ...prepared, pngBase64: 'AQ==', pngSha256: placedSha };
  }).mockResolvedValueOnce(undefined);
  await expect(bind(false).prepare(rawFile, storage, controller.signal, () => {})).rejects.toThrow('窗口已关闭');
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
  expect(mocks.invoke).toHaveBeenLastCalledWith('cancel_plugin_host_effect', {
    pluginId: UI_SLICE_PLUGIN_ID, requestId: mocks.invoke.mock.calls[0][1].requestId,
  });
  expect(mocks.save).not.toHaveBeenCalled();
});

it('原生回执不接受异常字节数或非 PNG 内容路径', async () => {
  const target = bind(true);
  const signal = new AbortController().signal;
  for (const file of [{ ...placedFile, bytes: 0 }, { ...placedFile, bytes: 32 * 1024 * 1024 + 1 },
    { ...placedFile, relativePath: `media/${placedSha}.jpg` }]) {
    mocks.invoke.mockResolvedValueOnce({ ...prepared, file });
    await expect(target.prepare(rawFile, storage, signal, () => {})).rejects.toThrow('未确认原位成品的文件身份');
  }
});

it.each([
  { created: true, moved: false, recycled: true },
  { created: false, moved: false, recycled: false },
  { created: true, moved: true, recycled: false },
])('旧项目写入后失败只回收归属仍明确的本次暂存：%j', async ({ created, moved, recycled }) => {
  const filePath = `${root}/placed.png`;
  mocks.invoke.mockResolvedValueOnce({ ...prepared, pngBase64: 'AQ==', pngSha256: placedSha });
  mocks.save.mockImplementationOnce(async (_data, _canvas, _name, options) => {
    if (created) await options.staging.write(filePath, async (markCreated: () => void) => { markCreated(); });
    return { filePath };
  });
  mocks.capture.mockImplementationOnce(async () => {
    if (moved) mocks.directory.mockResolvedValue('E:/different');
    throw new Error('无法冻结原位成品');
  });
  await expect(bind(false).prepare(rawFile, storage, new AbortController().signal, () => {}))
    .rejects.toThrow(moved ? '目录归属未能确认' : '目录写入失败');
  if (recycled) expect(mocks.trash).toHaveBeenCalledExactlyOnceWith(filePath, root, expect.any(Function));
  else expect(mocks.trash).not.toHaveBeenCalled();
});

it('原生任务已完成后取消旧项目写入，不再调用已结束任务的取消命令', async () => {
  const controller = new AbortController();
  const filePath = `${root}/placed.png`;
  mocks.invoke.mockResolvedValueOnce({ ...prepared, pngBase64: 'AQ==', pngSha256: placedSha });
  mocks.save.mockImplementationOnce(async (_data, _canvas, _name, options) => {
    await options.staging.write(filePath, async (markCreated: () => void) => { markCreated(); });
    controller.abort(new Error('窗口已关闭'));
    return { filePath };
  });
  await expect(bind(false).prepare(rawFile, storage, controller.signal, () => {})).rejects.toThrow('窗口已关闭');
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(mocks.capture).not.toHaveBeenCalled();
  expect(mocks.trash).toHaveBeenCalledExactlyOnceWith(filePath, root, expect.any(Function));
});
