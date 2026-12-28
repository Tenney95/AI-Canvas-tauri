/** 原生 ComfyUI 视频在任务身份保存后显示本次实际使用的 H3 选项。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { DEFAULT_COMFY_H3_MEMORY_SETTINGS, type ComfyH3MemoryApplication } from '../../../src/types/comfyLaunch';
import { registerNativeVideoSubmissionGuard } from '../../../src/services/ai/nativeMedia/nativeVideoSubmissionGuard';
import { executeComfyUIVideoGenerate } from '../../../src/services/comfyWorkflow/comfyWorkflowService';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  policy: vi.fn<typeof import('../../../src/services/comfyWorkflow/comfyH3Memory').applyComfyH3Memory>(),
  submit: vi.fn<typeof import('../../../src/services/ai/nativeMedia/nativeWorkflowTasks').submitNativeWorkflowTask>(),
  received: vi.fn<(taskId: string) => Promise<void>>(),
}));
vi.mock('../../../src/services/ai/httpTransport', () => ({ corsSafeFetch: mocks.fetch }));
vi.mock('../../../src/services/comfyWorkflow/comfyH3Memory', async (original) => ({
  ...await original<typeof import('../../../src/services/comfyWorkflow/comfyH3Memory')>(),
  applyComfyH3Memory: mocks.policy,
}));
vi.mock('../../../src/services/ai/nativeMedia/nativeWorkflowTasks', async (original) => ({
  ...await original<typeof import('../../../src/services/ai/nativeMedia/nativeWorkflowTasks')>(),
  submitNativeWorkflowTask: mocks.submit,
}));
vi.mock('../../../src/services/comfyWorkflow/comfyProgress', () => ({
  createComfyProgressSession: () => ({ waitUntilReady: async () => {}, bindPrompt: () => {}, close: () => {} }),
}));

const params = { workflowId: 'wf', provider: 'comfyui', model: 'comfyui/workflow', prompt: '视频' };
const applied: ComfyH3MemoryApplication = {
  preset: 'custom', settings: { ...DEFAULT_COMFY_H3_MEMORY_SETTINGS, preset: 'custom', attentionHeadChunks: 7 },
  applied: ['attention', 'feedForward', 'textEncoderCpu', 'vaeTiling'],
};
const receipt = () => useAppStore.getState().nodes[0].data.comfyH3MemoryApplied;
const run = (signal?: AbortSignal) => executeComfyUIVideoGenerate(
  { ...params, nodeId: 'video' }, signal, [], {}, registerNativeVideoSubmissionGuard(() => {}),
);

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: 'project',
    projectLoadStatus: 'ready',
    config: { ...useAppStore.getState().config, comfyUIUrl: 'http://localhost:8188' },
    workflows: [{ id: 'wf', name: '视频', category: 'ai-video', createdAt: 1, fileName: 'h3.json',
      fileContent: JSON.stringify({ '9': { class_type: 'SaveVideo', inputs: {} } }) }],
    nodes: [{ id: 'video', type: 'ai-video', position: { x: 0, y: 0 }, data: {
      ...params, type: 'ai-video', label: '测试', status: 'loading', comfyH3MemoryPreset: 'inherit',
    } }],
  });
  mocks.policy.mockReset().mockResolvedValue(applied);
  mocks.fetch.mockReset().mockImplementation(async (url: string) => {
    if (!url.endsWith('/prompt')) throw new Error('意外的请求');
    return Response.json({ prompt_id: 'accepted' });
  });
  mocks.received.mockReset().mockResolvedValue(undefined);
  mocks.submit.mockReset().mockImplementation(async (input) => {
    await input.submit(0, input.signal, mocks.received);
    throw Object.assign(new Error('等待下载'), { name: 'NativeMediaTaskPending' });
  });
});

afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

describe('原生 H3 工作流提交回执', () => {
  it('确认原生任务身份后即显示已提交的工作流、分块与选项，不必等待视频下载', async () => {
    mocks.received.mockImplementationOnce(async () => { expect(receipt()).toBeUndefined(); });
    await expect(run()).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
    expect(mocks.received).toHaveBeenCalledExactlyOnceWith('accepted');
    expect(receipt()).toEqual({ ...applied, workflowId: 'wf' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('本次关闭优化并成功提交才清空上次的回执', async () => {
    useAppStore.getState().updateNodeDataTransient('video', {
      comfyH3MemoryPreset: 'off', comfyH3MemoryApplied: { ...applied, workflowId: 'wf' },
    });
    mocks.policy.mockResolvedValueOnce(undefined);
    await expect(run()).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
    expect(mocks.received).toHaveBeenCalledOnce();
    expect(receipt()).toBeUndefined();
  });

  it('服务拒绝或本地未能保存任务身份时不显示新回执', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { message: '未受理' } }, { status: 400 }));
    await expect(run()).rejects.toThrow('未受理');
    expect(mocks.received).not.toHaveBeenCalled();
    expect(receipt()).toBeUndefined();
    mocks.received.mockRejectedValueOnce(new Error('未登记'));
    await expect(run()).rejects.toThrow('未登记');
    expect(receipt()).toBeUndefined();
  });

  it.each(['项目', '版本', '输入', '工作流', '取消'])('任务登记期间变更%s时不写过期回执', async (kind) => {
    const controller = new AbortController();
    mocks.received.mockImplementationOnce(async () => {
      const state = useAppStore.getState();
      if (kind === '项目') useAppStore.setState({ currentProjectId: 'other' });
      if (kind === '版本') state.setCanvasRevision(state.getCurrentRevision() + 1);
      if (kind === '输入') state.updateNodeDataTransient('video', { prompt: '新视频' });
      if (kind === '工作流') useAppStore.setState({ workflows: [{ ...state.workflows[0], fileContent: '{}' }] });
      if (kind === '取消') controller.abort();
    });
    await expect(run(controller.signal)).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
    expect(mocks.received).toHaveBeenCalledOnce();
    expect(receipt()).toBeUndefined();
  });
});
