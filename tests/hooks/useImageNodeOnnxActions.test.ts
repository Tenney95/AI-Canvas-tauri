import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Node } from '@xyflow/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';
import { useImageNodeOnnxActions } from '../../src/components/nodes/shared/image/useImageNodeOnnxActions';

const mock = vi.hoisted(() => ({
  getState: vi.fn(), listeners: new Set<(next: object, previous: object) => void>(), exists: vi.fn(), download: vi.fn(), cancel: vi.fn(),
  upscale: vi.fn(), matting: vi.fn(), dimensions: vi.fn(), listen: vi.fn(), unlisten: vi.fn(),
  addNode: vi.fn(), history: vi.fn(), toast: vi.fn(),
}));
vi.mock('../../src/store/useAppStore', () => ({
  generateId: () => 'result',
  useAppStore: { getState: mock.getState, subscribe: (callback: (next: object, previous: object) => void) => {
    mock.listeners.add(callback);
    return () => mock.listeners.delete(callback);
  } },
}));
vi.mock('../../src/services/onnxService', () => ({
  checkModelExists: mock.exists, imageUpscale: mock.upscale, subjectMatting: mock.matting,
}));
vi.mock('../../src/hooks/useModelDownload', () => ({
  useModelDownload: () => ({ download: mock.download, cancel: mock.cancel }),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: mock.listen }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock('../../src/services/fileService', () => ({
  buildNodeFileName: (label: string, extension: string) => `${label}.${extension}`,
  resolveProjectOutputPath: async (id: string, name: string) => `${id}/${name}`,
}));
vi.mock('../../src/components/nodes/shared/image/imageUtils', () => ({ computeImageNodeDimensions: mock.dimensions }));

const notify = () => mock.listeners.forEach((listener) => listener(mock.getState(), {}));
let source: Node<BaseNodeData>;
let project: string;
let revision: number;
let leaving: boolean;
const update = (id: string, patch: Partial<BaseNodeData>) => {
  if (source.id !== id) return;
  source = { ...source, data: { ...source.data, ...patch } };
  notify();
};

function mountActions() {
  let actions!: ReturnType<typeof useImageNodeOnnxActions>;
  function Probe() {
    actions = useImageNodeOnnxActions({ id: source.id, data: source.data, nodeWidth: 200, updateNodeDataTransient: update });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return actions;
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.listeners.clear();
  project = 'first';
  revision = 1;
  leaving = false;
  source = { id: 'source', type: 'ai-image', position: { x: 10, y: 8 },
    data: { type: 'ai-image', label: '原图', filePath: 'source.jpg', output: '原输出', status: 'idle' } };
  mock.getState.mockImplementation(() => ({
    currentProjectId: project, projects: [{ id: 'first' }, { id: 'second' }], getCurrentRevision: () => revision,
    isReturningToStartPage: leaving, nodes: [source], addNode: mock.addNode, commitToHistory: mock.history, showToast: mock.toast,
  }));
  mock.addNode.mockImplementation(() => mock.history());
  mock.exists.mockResolvedValue(true);
  mock.download.mockResolvedValue(true);
  mock.dimensions.mockResolvedValue({ nodeWidth: 80, nodeHeight: 60 });
  mock.listen.mockResolvedValue(mock.unlisten);
  mock.upscale.mockResolvedValue({ output_path: 'output.jpg', input_size: '10x8', output_size: '40x32' });
  mock.matting.mockResolvedValue({ subject_path: 'subject.png', input_size: '10x8' });
});

it('成功时在原图旁新增结果，撤销快照只由 addNode 提交一次', async () => {
  await mountActions().handleUpscale();
  expect(mock.addNode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ position: { x: 250, y: 8 },
    data: expect.objectContaining({ label: '原图 高清', filePath: 'output.jpg', nodeWidth: 80 }) }));
  expect(mock.history).toHaveBeenCalledTimes(1);
  expect(source.data).toMatchObject({ status: 'success', output: '原输出' });
  expect(mock.unlisten).toHaveBeenCalledTimes(1);
  expect(mock.listeners.size).toBe(0);
});

it('进度监听注册失败时清掉 loading，保留错误并允许重试', async () => {
  mock.listen.mockRejectedValueOnce(new Error('监听失败'));
  const actions = mountActions();
  await actions.handleUpscale();
  expect(source.data).toMatchObject({ status: 'error', output: '原输出', error: '监听失败' });
  expect(mock.upscale).not.toHaveBeenCalled();
  await actions.handleUpscale();
  expect(mock.addNode).toHaveBeenCalledTimes(1);
});

it.each(['切换到同名节点', '更换原图后改回', 'revision 变化', '返回启动页'])(
  '读取结果尺寸期间%s，丢弃迟到的成功并释放监听', async (change) => {
    let finish!: () => void;
    mock.dimensions.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ nodeWidth: 80, nodeHeight: 60 }); }));
    const request = mountActions().handleUpscale();
    await vi.waitFor(() => expect(mock.dimensions).toHaveBeenCalled());
    expect(source.data.status).toBe('loading');
    if (change === '切换到同名节点') {
      project = 'second';
      source = { ...source, data: { ...source.data, status: 'success', output: '新项目' } };
    } else if (change === '更换原图后改回') {
      update(source.id, { filePath: 'other.jpg' });
      update(source.id, { filePath: 'source.jpg' });
    } else if (change === 'revision 变化') revision++;
    else leaving = true;
    notify();
    finish();
    await request;
    expect(mock.addNode).not.toHaveBeenCalled();
    expect(mock.toast).not.toHaveBeenCalled();
    expect(source.data.status).not.toBe('loading');
    if (change === '切换到同名节点') expect(source.data.output).toBe('新项目');
    expect(mock.listeners.size).toBe(0);
    expect(mock.unlisten).toHaveBeenCalledTimes(1);
  },
);

it('模型确认按钮只处理发起请求时的原图', async () => {
  mock.exists.mockResolvedValue(false);
  const actions = mountActions();
  await actions.handleSubjectMatting();
  update(source.id, { filePath: 'new.jpg' });
  await actions.handleMattingDownloadConfirm();
  expect(mock.download).not.toHaveBeenCalled();
  expect(mock.matting).not.toHaveBeenCalled();
  expect(mock.listeners.size).toBe(0);
});

it('外部生成任务接手节点后，超分结果保留新任务的等待状态', async () => {
  let finish!: () => void;
  mock.dimensions.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ nodeWidth: 80, nodeHeight: 60 }); }));
  const request = mountActions().handleUpscale();
  await vi.waitFor(() => expect(mock.dimensions).toHaveBeenCalled());
  update(source.id, { mediaTaskStage: 'querying', generationStartedAt: 1234 });
  await Promise.resolve();
  finish();
  await request;
  expect(source.data).toMatchObject({ status: 'loading', mediaTaskStage: 'querying', generationStartedAt: 1234 });
  expect(mock.addNode).toHaveBeenCalledTimes(1);
});

it('两个动作同时推理，先完成的动作保留另一项的 loading', async () => {
  let finish!: () => void;
  mock.matting.mockImplementation(() => new Promise((resolve) => {
    finish = () => resolve({ subject_path: 'subject.png', input_size: '10x8' });
  }));
  const actions = mountActions();
  const matting = actions.handleSubjectMatting();
  await vi.waitFor(() => expect(mock.matting).toHaveBeenCalled());
  await actions.handleUpscale();
  expect(source.data).toMatchObject({ status: 'loading', output: 'AI 识别主体中...' });
  finish();
  await matting;
  expect(source.data).toMatchObject({ status: 'success', output: '原输出' });
  expect(mock.addNode).toHaveBeenCalledTimes(2);
});
