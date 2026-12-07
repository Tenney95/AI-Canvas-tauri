import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { useVideoDepthExtraction } from '../../src/components/nodes/shared/video/useVideoDepthExtraction';
import { VideoDepthModelRequiredError } from '../../src/services/videoDepthService';

const mocks = vi.hoisted(() => ({
  getState: vi.fn(),
  extract: vi.fn(),
  download: vi.fn(),
  cancel: vi.fn(),
  save: vi.fn(),
  toast: vi.fn(),
  addNode: vi.fn(),
  listeners: new Set<(state: object) => void>(),
}));

vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((selector: (state: ReturnType<typeof mocks.getState>) => unknown) => selector(mocks.getState()), {
    getState: mocks.getState,
    subscribe: (listener: (state: object) => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
  }),
  generateId: () => 'result',
}));
vi.mock('../../src/store/store.nodes', () => ({ collectKeepPaths: () => new Set() }));
vi.mock('../../src/store/store.utils', () => ({ derivedNodePlacement: () => ({ position: { x: 1, y: 2 } }) }));
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('../../src/hooks/useModelDownload', () => ({
  useModelDownload: () => ({ download: mocks.download, cancel: mocks.cancel, isDownloading: false }),
}));
vi.mock('../../src/services/videoDepthService', () => ({
  extractVideoDepth: mocks.extract,
  VideoDepthModelRequiredError: class extends Error {
    readonly modelName: string;

    constructor(modelName: string) {
      super('model required');
      this.modelName = modelName;
    }
  },
}));
vi.mock('../../src/services/fileService', () => ({
  isTauriEnv: () => true,
  buildNodeFileName: () => 'depth.mp4',
  saveBinaryToProjectData: mocks.save,
  moveToUndoTrash: vi.fn(),
}));
vi.mock('../../src/services/fs/core', () => ({ getNativeProjectOwner: () => undefined }));
vi.mock('../../src/services/nodeMediaCopy', () => ({ isNodeMediaCopySource: () => false }));

const sourcePath = 'G:/project/portrait.mp4';
const sourceUrl = 'file:///G:/project/portrait.mp4';
const model = 'video-depth-anything-small-644x364.onnx';
let projectId: string;

function mount() {
  let actions!: ReturnType<typeof useVideoDepthExtraction>;
  function Probe() {
    actions = useVideoDepthExtraction('source', sourceUrl, sourcePath);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return actions;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listeners.clear();
  projectId = 'project-a';
  mocks.getState.mockImplementation(() => ({
    currentProjectId: projectId,
    getCurrentRevision: () => 1,
    nodes: [{ id: 'source', data: { label: '源视频', videoUrl: sourceUrl, filePath: sourcePath } }],
    showToast: mocks.toast,
    addNode: mocks.addNode,
  }));
  mocks.extract.mockRejectedValueOnce(new VideoDepthModelRequiredError(model));
  mocks.download.mockResolvedValue(true);
  mocks.save.mockResolvedValue({ filePath: 'G:/project/depth.mp4', assetUrl: 'file:///G:/project/depth.mp4' });
});

it('下载确认只准备匹配模型，再次点击才保存深度视频', async () => {
  const actions = mount();
  const request = actions.handleExtractDepth();
  await vi.waitFor(() => expect(mocks.extract).toHaveBeenCalledOnce());
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
  actions.depthModelDialog.onConfirm();
  await request;
  expect(mocks.download).toHaveBeenCalledExactlyOnceWith([model]);
  expect(mocks.extract).toHaveBeenCalledOnce();
  expect(mocks.addNode).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();

  mocks.extract.mockResolvedValueOnce(new Blob(['depth'], { type: 'video/mp4' }));
  await actions.handleExtractDepth();
  expect(mocks.save).toHaveBeenCalledOnce();
  expect(mocks.addNode).toHaveBeenCalledOnce();
  expect(mocks.download).toHaveBeenCalledOnce();
});

it.each(['取消下载提示', '切换项目'])('%s时不下载、不保存', async (action) => {
  const actions = mount();
  const request = actions.handleExtractDepth();
  await vi.waitFor(() => expect(mocks.extract).toHaveBeenCalledOnce());
  if (action === '切换项目') {
    projectId = 'project-b';
    for (const listener of mocks.listeners) listener(mocks.getState());
    actions.depthModelDialog.onConfirm();
  } else {
    actions.depthModelDialog.onCancel();
  }
  await request;
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.addNode).not.toHaveBeenCalled();
});

it('模型下载失败时给出重试提示，且不保存视频', async () => {
  mocks.download.mockRejectedValueOnce(new Error('download failed'));
  const actions = mount();
  const request = actions.handleExtractDepth();
  await vi.waitFor(() => expect(mocks.extract).toHaveBeenCalledOnce());
  actions.depthModelDialog.onConfirm();
  await request;
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
    '视频深度模型下载失败，请检查网络和模型存储空间后重试', 'error',
  );
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.addNode).not.toHaveBeenCalled();
});
