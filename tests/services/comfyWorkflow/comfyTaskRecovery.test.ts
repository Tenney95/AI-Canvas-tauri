/**
 * comfyTaskRecovery — 回归测试：ComfyUI 任务恢复合同。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import {
  beginComfyNodeDelivery, cancelNodePolling, cleanupNodePolling, clearProjectTasks, completeComfyNodeTask, completeVideoNodeTask, getPendingTasksForProject,
  isComfyNodeDeliveryActive, subscribeComfyDeliveries,
  pauseComfyNodeDelivery, pauseVideoNodeTask, prepareMediaNodeGeneration, prepareVideoNodeGeneration, registerNodePolling, resumeComfyUINodeTask,
  resumeMediaNodeTask, resumePendingTasks, resumeVideoNodeTask, savePendingTask, VideoPollingPausedError,
} from '../../../src/services/pollManager';
import {
  cancelComfyPrompt, cancelComfyUINodeTask, executeComfyUIAudioGenerate, executeComfyUIGenerate, executeComfyUITextGenerate, executeComfyUIVideoGenerate,
} from '../../../src/services/comfyWorkflow/comfyWorkflowService';
import { COMFY_OUTPUT_UNAVAILABLE_MESSAGE, COMFY_TEXT_OUTPUT_UNAVAILABLE_MESSAGE, ComfyOutputUnavailableError, ComfyPendingError, ComfyQueryAuthorizationError, pollComfyHistory } from '../../../src/services/comfyWorkflow/comfyPolling';
import type { ComfyOutputFile } from '../../../src/services/comfyWorkflow/comfyOutputs';
import { MediaPersistenceError } from '../../../src/services/fileService';
import { getNodeHistoryEntries } from '../../../src/services/indexedDbService';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), history: vi.fn(), queue: vi.fn(), cancel: vi.fn(), persist: vi.fn(), bindPrompt: vi.fn() }));
vi.mock('../../../src/services/ai/httpTransport', () => ({ corsSafeFetch: mocks.fetch }));
vi.mock('../../../src/services/fileService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/services/fileService')>(),
  persistMediaUrlToProjectData: mocks.persist,
}));
vi.mock('../../../src/services/comfyWorkflow/comfyProgress', () => ({ createComfyProgressSession: () => ({
  clientId: 'test-client', requestId: 'test-request', waitUntilReady: async () => {}, bindPrompt: mocks.bindPrompt, close: () => {},
}) }));

const task = {
  nodeId: 'n1', projectId: 'p1', nodeType: 'ai-image', provider: 'comfyui',
  taskId: 'prompt-1', taskType: 'comfyui', baseUrl: 'http://comfy.test:8188', submitted: true,
} as const;
const params = { nodeId: 'n1', prompt: 'cat', model: 'comfyui/workflow', provider: 'comfyui', workflowId: 'wf-1' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const completed = () => json({ 'prompt-1': { status: { completed: true }, outputs: { '9': { images: [{ filename: 'out.png' }] } } } });
const completedVideo = () => json({ 'prompt-1': { status: { completed: true }, outputs: {
  '9': { images: [{ filename: 'out.mp4', subfolder: 'video', type: 'output' }], animated: [true] },
} } });
const completedAudio = () => json({ 'prompt-1': { status: { completed: true }, outputs: {
  '9': { audio: [{ filename: 'out.flac', type: 'output' }] },
} } });
const completedText = (text = '最终生成文本') => json({ 'prompt-1': { status: { completed: true }, outputs: {
  '1': { text: ['输入展示，不是生成结果'] }, '9': { text: [text, '第二行'] },
} } });
const pending = () => getPendingTasksForProject('p1');
const promptCalls = () => mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith('/prompt'));

function configureVideo() {
  useAppStore.setState({
    nodes: [{ id: 'n1', type: 'ai-video', position: { x: 0, y: 0 }, data: {
      type: 'ai-video', label: 'test', provider: 'comfyui', model: params.model, workflowId: params.workflowId,
      prompt: params.prompt, seedanceRatio: '9:16', status: 'loading',
    } }],
    workflows: [{ id: 'wf-1', name: 'test', category: 'ai-video', createdAt: 1, fileName: 'test.json',
      fileContent: JSON.stringify({ '9': { class_type: 'SaveVideo', inputs: {} } }),
    }],
  });
  mocks.history.mockImplementation(async () => completedVideo());
}

function configureText() {
  useAppStore.setState({
    nodes: [{ id: 'n1', type: 'ai-text', position: { x: 0, y: 0 }, data: {
      type: 'ai-text', label: 'text', provider: 'comfyui', model: params.model, workflowId: params.workflowId,
      prompt: params.prompt, output: '原有文本', status: 'loading',
    } }],
    workflows: [{ id: 'wf-1', name: 'text', category: 'ai-text', createdAt: 1, fileName: 'text.json',
      fileContent: JSON.stringify({ '1': { class_type: 'TE_text_display', inputs: { text: 'input' } },
        '9': { class_type: 'SaveText', inputs: { text: ['1', 0] } } }),
    }],
  });
  mocks.history.mockImplementation(async () => completedText());
}

beforeEach(() => {
  // IndexedDB 用真实 setImmediate 推进事务，仅模拟轮询所用的时钟和计时器。
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: 'p1',
    projectLoadStatus: 'ready',
    projects: [
      { id: 'p1', name: '项目一', createdAt: 1, updatedAt: 1 },
      { id: 'p2', name: '项目二', createdAt: 1, updatedAt: 1 },
    ],
    config: { ...useAppStore.getState().config, comfyUIUrl: task.baseUrl },
    nodes: [{ id: 'n1', type: 'ai-image', position: { x: 0, y: 0 }, data: { type: 'ai-image', label: 'test', provider: 'comfyui', status: 'loading' } }],
    workflows: [{ id: 'wf-1', name: 'test', category: 'ai-image', createdAt: 1, fileName: 'test.json', fileContent: JSON.stringify({ '9': { class_type: 'SaveImage', inputs: {} } }) }],
  });
  mocks.history.mockReset().mockImplementation(async () => completed());
  mocks.queue.mockReset().mockImplementation(async () => json({ queue_running: [], queue_pending: [] }));
  mocks.cancel.mockReset().mockResolvedValue(json({ cancelled: true }));
  mocks.bindPrompt.mockReset();
  mocks.persist.mockReset().mockImplementation(async (url: string) => ({ mediaUrl: url, sourceUrl: url }));
  mocks.fetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/prompt')) return json({ prompt_id: 'prompt-1' });
    if (url.includes('/history/')) return mocks.history(url, init);
    if (url.includes('/api/jobs/')) return mocks.cancel(url, init);
    if (url.includes('/object_info')) return json({});
    if (url.endsWith('/queue')) return mocks.queue(url, init);
    throw new Error(`Unexpected test request: ${url}`);
  });
});

afterEach(() => {
  cancelNodePolling('n1');
  clearProjectTasks('p1');
  vi.useRealTimers();
});

describe('删除画布上的 ComfyUI 节点', () => {
  it.each(['单删', '批量', '整组', 'React Flow'])('%s 只移除原服务器上的对应排队项', async (mode) => {
    const node = useAppStore.getState().nodes[0];
    const group = { id: 'group', type: 'group', position: node.position, data: { type: 'comment' as const, label: '组' } };
    useAppStore.setState({
      config: { ...useAppStore.getState().config, comfyUIUrl: 'http://other.test:8188' },
      ...(mode === '整组' ? { nodes: [group, { ...node, parentId: group.id }], selectedNodeIds: [group.id] } : {}),
    });
    savePendingTask(task);
    const signal = registerNodePolling(node.id);
    mocks.cancel.mockResolvedValueOnce(json({}, 404));
    mocks.queue.mockResolvedValueOnce(json({ queue_pending: [[0, task.taskId], [1, 'other']], queue_running: [] }))
      .mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({ queue_pending: [[1, 'other']], queue_running: [] }));
    mocks.history.mockResolvedValueOnce(json({}));
    const store = useAppStore.getState();
    if (mode === '整组') store.deleteSelectedCanvasElements();
    else if (mode === '批量') await store.deleteNodesBatch([node.id, node.id]);
    else if (mode === 'React Flow') store.onNodesChange([{ type: 'remove', id: node.id }]);
    else store.deleteNode(node.id);
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(mocks.queue).toHaveBeenCalledTimes(3);
      expect(pending()).toEqual([]);
    });
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(`${task.baseUrl}/api/jobs/${task.taskId}/cancel`, expect.objectContaining({ method: 'POST' }));
    expect(mocks.queue).toHaveBeenNthCalledWith(2, `${task.baseUrl}/queue`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ delete: [task.taskId] }),
    }));
    expect(useAppStore.getState().nodes).toEqual([]);
    if (mode === '单删') {
      await expect(useAppStore.getState().undo()).resolves.toBe(true);
      expect(useAppStore.getState().nodes[0].id).toBe(node.id);
      expect(promptCalls()).toHaveLength(0);
    }
  });

  it('旧版仍在运行时提示未确认并保留原任务，禁止全局中断', async () => {
    const receipt = savePendingTask(task);
    const signal = registerNodePolling(task.nodeId);
    mocks.cancel.mockResolvedValueOnce(json({}, 404));
    mocks.queue.mockResolvedValueOnce(json({ queue_running: [[0, task.taskId]], queue_pending: [] }));
    useAppStore.getState().deleteNode(task.nodeId);
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(useAppStore.getState().toast.message).toContain('ComfyUI 取消尚未确认'));
    expect(pending()).toMatchObject([receipt]);
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).endsWith('/interrupt'))).toBe(false);
  });

  it.each(['空历史', '已成功'])('旧版队列为空且%s时不能判为已取消', async (mode) => {
    const receipt = savePendingTask(task);
    mocks.cancel.mockResolvedValueOnce(json({}, 404));
    mocks.history.mockResolvedValueOnce(mode === '空历史' ? json({}) : completed());
    useAppStore.getState().deleteNode(task.nodeId);
    await vi.waitFor(() => expect(mocks.history).toHaveBeenCalledOnce());
    expect(pending()).toMatchObject([{ ...receipt, mediaRecoveryState: 'query_paused' }]);
    expect(useAppStore.getState().toast.message).toContain('ComfyUI 取消尚未确认');
  });

  it('删除后重开原项目，定向取消的结果尚未返回时仍保留原回执', async () => {
    const receipt = savePendingTask(task);
    let finish!: (response: Response) => void;
    mocks.cancel.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    mocks.history.mockResolvedValueOnce(json({}));
    useAppStore.getState().deleteNode(task.nodeId);
    await vi.waitFor(() => expect(mocks.cancel).toHaveBeenCalledOnce());
    await resumePendingTasks('p1');
    const retained = pending();
    finish(json({ cancelled: true }));
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(retained).toMatchObject([receipt]);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it('删除其他项目的同 ID 节点不会停止原项目的轮询或远端任务', async () => {
    const receipt = savePendingTask(task);
    const signal = registerNodePolling(task.nodeId);
    useAppStore.setState({ currentProjectId: 'p2' });
    useAppStore.getState().deleteNode(task.nodeId);
    await vi.waitFor(() => expect(useAppStore.getState().nodes).toEqual([]));
    expect(signal.aborted).toBe(false);
    expect(pending()).toMatchObject([receipt]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('删除后收到的取消回执不能清理同 ID 的新尝试', async () => {
    savePendingTask(task);
    let finish!: (response: Response) => void;
    mocks.cancel.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    useAppStore.getState().deleteNode(task.nodeId);
    await vi.waitFor(() => expect(mocks.cancel).toHaveBeenCalledOnce());
    const replacement = savePendingTask(task);
    const signal = registerNodePolling(task.nodeId);
    finish(json({ cancelled: true }));
    await vi.waitFor(() => expect(mocks.queue).toHaveBeenCalled());
    expect(pending()).toMatchObject([replacement]);
    expect(signal.aborted).toBe(false);
  });

  it('已有输出待保存时不向服务器取消已生成的任务', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'save_pending', comfyOutputFile: { filename: 'out.png', type: 'output' } });
    useAppStore.getState().deleteNode(task.nodeId);
    await vi.waitFor(() => expect(useAppStore.getState().nodes).toEqual([]));
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('提交中删除，迟到的 prompt_id 仍按原任务取消，不重新提交', async () => {
    let respond!: (response: Response) => void;
    const fetch = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string, init?: RequestInit) => url.endsWith('/prompt')
      ? new Promise<Response>((resolve) => { respond = resolve; }) : fetch(url, init));
    const running = expect(executeComfyUIGenerate(params)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(1));
    useAppStore.getState().deleteNode(task.nodeId);
    expect(mocks.cancel).not.toHaveBeenCalled();
    respond(json({ prompt_id: 'late-id' }));
    await running;
    await vi.waitFor(() => expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(
      `${task.baseUrl}/api/jobs/late-id/cancel`, expect.objectContaining({ method: 'POST' }),
    ));
    expect(promptCalls()).toHaveLength(1);
  });
});

describe('ComfyUI 任务恢复合同', () => {
  it('ID 已落盘后进度绑定抛错仍保留原回执，不由 finally 清掉', async () => {
    mocks.bindPrompt.mockImplementationOnce(() => { throw new Error('progress binding failed'); });
    await expect(executeComfyUIGenerate(params)).rejects.toMatchObject({ name: 'MediaTaskPausedError', reason: 'query_interrupted' });
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', submitted: true, mediaRecoveryState: 'query_paused' });
    await resumeComfyUINodeTask('n1');
    expect(pending()).toHaveLength(0);
    expect(promptCalls()).toHaveLength(1);
  });

  it('发送期间原 attempt 被明确解除后，迟到回执不能覆盖或删除新记录', async () => {
    let respond!: (response: Response) => void;
    const fetch = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string, init?: RequestInit) => String(url).endsWith('/prompt')
      ? new Promise<Response>((resolve) => { respond = resolve; }) : fetch(url, init));
    const running = expect(executeComfyUIGenerate(params)).rejects.toThrow('回执所属记录已变化');
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(1));
    const replacement = savePendingTask({ ...task, taskId: 'replacement' });
    respond(json({ prompt_id: 'prompt-1' }));
    await running;
    expect(pending()[0]).toMatchObject(replacement);
  });

  it.each([
    ['图片', executeComfyUIGenerate], ['音频', executeComfyUIAudioGenerate], ['视频', executeComfyUIVideoGenerate],
  ] as const)('%s 提交已发送但响应丢失时保留未知记录，禁止重投', async (kind, generate) => {
    if (kind === '视频') configureVideo();
    if (kind === '音频') useAppStore.setState({
      nodes: [{ id: 'n1', type: 'ai-audio', position: { x: 0, y: 0 },
        data: { type: 'ai-audio', label: '音频', provider: 'comfyui', status: 'loading' } }],
      workflows: [{ id: 'wf-1', name: 'test', category: 'ai-audio', createdAt: 1, fileName: 'audio.json',
        fileContent: JSON.stringify({ '9': { class_type: 'SaveAudio', inputs: {} } }) }],
    });
    const fetch = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string, init?: RequestInit) => String(url).endsWith('/prompt')
      ? Promise.reject(new TypeError('connection closed')) : fetch(url, init));
    await expect(generate(params)).rejects.toMatchObject({ name: 'MediaTaskPausedError', reason: 'submit_unknown' });
    expect(pending()[0]).toMatchObject({ taskId: '', submitted: false, mediaSubmissionUncertain: true, mediaRecoveryState: 'submit_unknown' });
    await resumePendingTasks('p1');
    expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('submit_unknown');
    expect(() => prepareMediaNodeGeneration('n1')).toThrow('提交状态未知');
    await expect(generate(params)).rejects.toThrow('未确认结束');
    expect(promptCalls()).toHaveLength(1);
  });

  it('同名节点改成另一种媒体后保持原输出，未知提交仍阻止再次发单', async () => {
    savePendingTask({ ...task, nodeType: 'ai-audio', taskId: '', submitted: false, mediaSubmissionUncertain: true });
    await resumePendingTasks('p1');
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ type: 'ai-image', status: 'loading' });
    expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBeUndefined();
    expect(() => prepareMediaNodeGeneration('n1')).toThrow('提交状态未知');
    expect(promptCalls()).toHaveLength(0);
  });

  it.each([400, 429, 504])('提交 HTTP %s 区分明确拒绝与网关结果未知', async (status) => {
    const fetch = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string, init?: RequestInit) => String(url).endsWith('/prompt')
      ? Promise.resolve(json({ error: { message: 'validation or gateway failure' } }, status)) : fetch(url, init));
    await expect(executeComfyUIGenerate(params)).rejects.toThrow();
    expect(pending()).toHaveLength(status === 400 ? 0 : 1);
    if (status !== 400) expect(pending()[0].mediaRecoveryState).toBe('submit_unknown');
  });

  it('停止发送中的任务后，迟到的有效 ID 先保存，再响应停止，不再发生成请求', async () => {
    let respond!: (response: Response) => void;
    const fetch = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation((url: string, init?: RequestInit) => String(url).endsWith('/prompt')
      ? new Promise<Response>((resolve) => { respond = resolve; }) : fetch(url, init));
    const running = expect(executeComfyUIGenerate(params)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(promptCalls()).toHaveLength(1));
    await expect(cancelComfyUINodeTask('n1')).resolves.toBe('local-stopped');
    expect(pending()[0]).toMatchObject({ mediaSubmissionUncertain: true, mediaRecoveryState: 'submit_unknown' });
    respond(json({ prompt_id: 'prompt-1' }));
    await running;
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', submitted: true, mediaSubmissionUncertain: false, mediaRecoveryState: 'query_paused' });
    await resumeComfyUINodeTask('n1');
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
  });

  it('旧版正在运行的任务只停止本地等待，绝不发送全局 interrupt', async () => {
    savePendingTask(task);
    mocks.cancel.mockImplementation(async () => json({}, 404));
    mocks.queue.mockImplementation(async () => json({ queue_pending: [], queue_running: [[0, task.taskId]] }));
    await expect(cancelComfyUINodeTask('n1')).resolves.toBe('local-stopped');
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'disconnected', mediaRecoveryState: 'query_paused' });
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).endsWith('/interrupt'))).toBe(false);
  });

  it('定向取消原生任务后核对队列和历史，保留恰好完成的产物', async () => {
    await expect(cancelComfyPrompt(task.baseUrl, task.taskId, true)).resolves.toBe(false);
    mocks.history.mockResolvedValueOnce(json({ 'prompt-1': { status: { status_str: 'error' } } }));
    await expect(cancelComfyPrompt(task.baseUrl, task.taskId, true)).resolves.toBe(true);
    expect(mocks.cancel).toHaveBeenLastCalledWith(`${task.baseUrl}/api/jobs/${task.taskId}/cancel`, expect.objectContaining({ method: 'POST' }));
    expect(mocks.history).toHaveBeenLastCalledWith(`${task.baseUrl}/history/${task.taskId}`, expect.anything());
  });

  it('旧版排队删除期间转为运行时不清回执；再次核对确认退出后才结束', async () => {
    savePendingTask(task);
    mocks.cancel.mockImplementation(async () => json({}, 404));
    let reads = 0;
    mocks.queue.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({});
      reads += 1;
      return json(reads === 1 ? { queue_pending: [[0, task.taskId]], queue_running: [] }
        : { queue_pending: [], queue_running: [[0, task.taskId]] });
    });
    await expect(cancelComfyUINodeTask('n1')).resolves.toBe('local-stopped');
    expect(reads).toBe(2);
    expect(pending()).toHaveLength(1);
    mocks.queue.mockImplementation(async () => json({ queue_pending: [], queue_running: [] }));
    await expect(cancelComfyUINodeTask('n1')).resolves.toBe('remote-ended');
    expect(pending()).toEqual([]);
  });

  it('音频任务只返回封面时保留输出不兼容状态，恢复不能把图片当音频交付', async () => {
    useAppStore.getState().updateNodeDataTransient('n1', { type: 'ai-audio' });
    await expect(executeComfyUIAudioGenerate(params)).rejects.toBeInstanceOf(ComfyOutputUnavailableError);
    await resumeComfyUINodeTask('n1');
    expect(pending()[0]).toMatchObject({ comfyRecoveryState: 'output_unavailable' });
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(promptCalls()).toHaveLength(1);
  });

  it.each([true, false])('旧音频回执中的封面缓存重新查 history，不直接下载图片（有音频=%s）', async (hasAudio) => {
    useAppStore.getState().updateNodeDataTransient('n1', { type: 'ai-audio' });
    savePendingTask({ ...task, nodeType: 'ai-audio', comfyRecoveryState: 'save_pending',
      comfyOutputFile: { filename: 'old-cover.png', type: 'output' } });
    mocks.history.mockImplementation(async () => hasAudio ? completedAudio() : completed());
    await resumeComfyUINodeTask('n1');
    expect(mocks.history).toHaveBeenCalledOnce();
    expect(mocks.persist.mock.calls.some(([url]) => String(url).includes('.png'))).toBe(false);
    if (hasAudio) {
      expect(mocks.persist).toHaveBeenCalledWith(expect.stringContaining('out.flac'), expect.anything(), expect.anything(), expect.anything(), expect.anything());
      expect(pending()).toHaveLength(0);
    } else {
      expect(mocks.persist).not.toHaveBeenCalled();
      expect(pending()[0].comfyRecoveryState).toBe('output_unavailable');
    }
  });

  it.each(['ai-image', 'ai-audio'] as const)('%s 远端完成先保留原任务，调用方交付后才清理', async (nodeType) => {
    useAppStore.getState().updateNodeDataTransient('n1', { type: nodeType });
    if (nodeType === 'ai-audio') mocks.history.mockImplementation(async () => completedAudio());
    const result = await (nodeType === 'ai-audio' ? executeComfyUIAudioGenerate(params) : executeComfyUIGenerate(params));
    expect(result.comfyTaskId).toBe('prompt-1');
    expect(result.taskReceipt).toEqual({ projectId: pending()[0].projectId, nodeId: 'n1', taskId: 'prompt-1', attemptId: pending()[0].attemptId });
    expect(result.taskReceipt?.attemptId).toBeTruthy();
    expect(pending()[0].mediaRecoveryState).toBe('delivery_pending');
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', comfyRecoveryState: 'save_pending',
      comfyOutputFile: { filename: nodeType === 'ai-audio' ? 'out.flac' : 'out.png' } });
    expect(result).not.toHaveProperty('file');
    await expect(executeComfyUIGenerate(params)).rejects.toThrow('未交付');
    expect(promptCalls()).toHaveLength(1);
    completeComfyNodeTask('n1', 'old-prompt');
    expect(pending()).toHaveLength(1);
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'success' });
    completeComfyNodeTask('n1', result.comfyTaskId);
    expect(pending()).toEqual([]);
  });

  it.each(['ai-image', 'ai-audio'] as const)('%s 下载失败及重新进入保留原 promptId，续取不重新提交', async (nodeType) => {
    useAppStore.getState().updateNodeDataTransient('n1', { type: nodeType });
    mocks.history.mockImplementation(async () => nodeType === 'ai-audio' ? completedAudio() : completed());
    await (nodeType === 'ai-audio' ? executeComfyUIAudioGenerate(params) : executeComfyUIGenerate(params));
    mocks.persist.mockRejectedValueOnce(new MediaPersistenceError(new Error('HTTP 403 /private/output?token=secret')));
    await resumeComfyUINodeTask('n1');
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', comfyRecoveryState: 'save_pending' });
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ mediaTaskState: 'delivery_pending', error: undefined });
    expect(pending()[0].mediaFailureDiagnostic).toEqual({ kind: 'persistence', failureKind: 'http', httpStatus: 403 });
    expect(JSON.stringify(pending())).not.toMatch(/private|secret/);
    const calls = mocks.history.mock.calls.length;
    await resumePendingTasks('p1');
    expect(mocks.history).toHaveBeenCalledTimes(calls);
    expect(pending()).toHaveLength(1);
    await resumeComfyUINodeTask('n1');
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
    expect(promptCalls()).toHaveLength(1);
  });

  it.each([
    { nodeType: 'ai-image', generate: executeComfyUIGenerate, complete: completed, file: { filename: 'out.png' } },
    { nodeType: 'ai-audio', generate: executeComfyUIAudioGenerate, complete: completedAudio, file: { filename: 'out.flac', type: 'output' } },
    { nodeType: 'ai-video', generate: executeComfyUIVideoGenerate, complete: completedVideo, file: { filename: 'out.mp4', subfolder: 'video', type: 'output' } },
  ] as const)('$nodeType 历史清空及当前服务地址改变后，仍从原服务续取已确认文件', async ({ nodeType, generate, complete, file }) => {
    if (nodeType === 'ai-video') configureVideo();
    else useAppStore.getState().updateNodeDataTransient('n1', { type: nodeType });
    mocks.history.mockImplementation(complete);
    await generate(params);
    expect(pending()[0].comfyOutputFile).toEqual(file);
    const queries = mocks.history.mock.calls.length;
    mocks.history.mockImplementation(async () => json({}));
    useAppStore.setState({ config: { ...useAppStore.getState().config, comfyUIUrl: 'http://other.test:8188' } });
    await resumeComfyUINodeTask('n1');
    expect(mocks.history).toHaveBeenCalledTimes(queries);
    expect(mocks.persist).toHaveBeenCalledWith(expect.stringContaining(`${task.baseUrl}/view?filename=${file.filename}`),
      'p1', nodeType, 'test', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
  });

  it.each([403, 404, 410])('已记录的临时文件下载 HTTP %i 后仍保留原文件与安全诊断', async (status) => {
    const file = { filename: '图片.png', subfolder: '测试/preview', type: 'temp' };
    savePendingTask({ ...task, comfyRecoveryState: 'save_pending', comfyOutputFile: file });
    mocks.persist.mockRejectedValueOnce(new MediaPersistenceError(new Error(`HTTP ${status} /private?token=secret`)));
    await resumeComfyUINodeTask('n1');
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'save_pending', comfyOutputFile: file,
      mediaFailureDiagnostic: { kind: 'persistence', failureKind: 'http', httpStatus: status } });
    expect(JSON.stringify(pending())).not.toMatch(/private|secret/);
    expect(mocks.history).not.toHaveBeenCalled();
    await resumeComfyUINodeTask('n1');
    expect(pending()).toEqual([]);
    expect(mocks.persist.mock.calls[1][0]).toContain('&subfolder=%E6%B5%8B%E8%AF%95%2Fpreview&type=temp');
    expect(promptCalls()).toHaveLength(0);
  });

  it('首次保存失败的诊断跨 finally 和项目重新进入保留', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'save_pending' });
    const error = new MediaPersistenceError(new Error('HTTP 404 /private?token=secret'));
    pauseComfyNodeDelivery('n1', task.taskId, () => true, error);
    pauseComfyNodeDelivery('n1', task.taskId, () => true);
    await resumePendingTasks('p1');
    expect(pending()[0].mediaFailureDiagnostic).toEqual({ kind: 'persistence', failureKind: 'http', httpStatus: 404 });
    expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('delivery_pending');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(pending())).not.toMatch(/private|secret/);
  });

  it.each([
    { filename: '' }, { filename: '../out.png' }, { filename: 'C:\\private\\out.png' },
    { filename: '/private/out.png' }, { filename: 'out.png', subfolder: '../private' },
    { filename: 'out.png', type: 'private' }, { filename: 'out.png', subfolder: 7 },
  ])('持久化读取丢弃无效文件描述，旧记录回退查询历史：%j', async (file) => {
    // 直接写旧存储，验证 loadAll 的信任边界，而非只覆盖正常保存入口。
    localStorage.setItem('ai_canvas_pending_tasks', JSON.stringify([{ ...task, comfyOutputFile: file }]));
    expect(pending()[0].comfyOutputFile).toBeUndefined();
    await resumeComfyUINodeTask('n1');
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(pending()).toEqual([]);
  });

  it('文件描述白名单在保存与再次读取时均不保留额外元数据', () => {
    savePendingTask({ ...task, comfyOutputFile: { filename: 'out.png', subfolder: '角色', type: 'output',
      url: '/private?token=secret', apiKey: 'secret' } as ComfyOutputFile });
    expect(pending()[0].comfyOutputFile).toEqual({ filename: 'out.png', subfolder: '角色', type: 'output' });
    expect(localStorage.getItem('ai_canvas_pending_tasks')).not.toMatch(/private|secret|apiKey/);
  });

  it.each([{ completed: true }, { status_str: 'success' }])('明确完成但无目标文件立即说明，保留任务且重开不盲目重投：%j', async (status) => {
    mocks.history.mockImplementation(async () => json({ 'prompt-1': { status, outputs: {} } }));
    await expect(executeComfyUIGenerate(params)).rejects.toBeInstanceOf(ComfyOutputUnavailableError);
    const receipt = { taskId: pending()[0].taskId, attemptId: pending()[0].attemptId };
    expect(pending()[0].comfyRecoveryState).toBe('output_unavailable');
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'error', error: COMFY_OUTPUT_UNAVAILABLE_MESSAGE });
    await resumePendingTasks('p1');
    expect(pending()[0]).toMatchObject({ ...receipt, comfyRecoveryState: 'output_unavailable' });
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(promptCalls()).toHaveLength(1);
    await expect(executeComfyUIGenerate(params)).rejects.toThrow('未确认结束');
  });

  it('旧交付回执既不清除新任务，也不改写已失效画布的状态', () => {
    savePendingTask({ ...task, comfyRecoveryState: 'save_pending' });
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'idle', imageUrl: 'asset://new.png' });
    pauseComfyNodeDelivery('n1', task.taskId, () => false);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', imageUrl: 'asset://new.png' });
    savePendingTask({ ...task, taskId: 'new-prompt', comfyRecoveryState: 'save_pending' });
    completeComfyNodeTask('n1', task.taskId);
    pauseComfyNodeDelivery('n1', task.taskId, () => true);
    expect(pending()[0].taskId).toBe('new-prompt');
    expect(useAppStore.getState().nodes[0].data.status).toBe('idle');
  });

  it('真实落盘期间禁止重入，过期交付结束后释放续取入口而不改写节点', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'save_pending' });
    const changed = vi.fn();
    const unsubscribe = subscribeComfyDeliveries(changed);
    beginComfyNodeDelivery('n1', task.taskId);
    expect(isComfyNodeDeliveryActive('p1', 'n1')).toBe(true);
    expect(isComfyNodeDeliveryActive('p2', 'n1')).toBe(false);
    await resumeComfyUINodeTask('n1');
    expect(mocks.history).not.toHaveBeenCalled();
    pauseComfyNodeDelivery('n1', task.taskId, () => false);
    expect(isComfyNodeDeliveryActive('p1', 'n1')).toBe(false);
    expect(pending()[0].comfyRecoveryState).toBe('save_pending');
    expect(useAppStore.getState().nodes[0].data.status).toBe('loading');
    expect(changed).toHaveBeenCalledTimes(2);
    beginComfyNodeDelivery('n1', task.taskId);
    clearProjectTasks('p1');
    expect(isComfyNodeDeliveryActive('p1', 'n1')).toBe(false);
    unsubscribe();
  });

  it('恢复查询期间画布 revision 改变，迟到结果不能被当作新节点的产物', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'save_pending' });
    mocks.history.mockImplementationOnce(async () => {
      useAppStore.getState().setCanvasRevision(useAppStore.getState().getCurrentRevision() + 1);
      return completed();
    });
    await resumeComfyUINodeTask('n1');
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(useAppStore.getState().nodes[0].data.imageUrl).toBeUndefined();
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', comfyRecoveryState: 'save_pending' });
  });

  it.each([
    ['图片', () => executeComfyUIGenerate(params)],
    ['视频', () => executeComfyUIVideoGenerate(params)],
    ['音频', () => executeComfyUIAudioGenerate(params)],
  ] as const)('%s 查询中断保留任务，继续查询不再次生成', async (kind, generate) => {
    if (kind === '视频') configureVideo();
    if (kind === '音频') useAppStore.getState().updateNodeDataTransient('n1', { type: 'ai-audio' });
    mocks.history.mockRejectedValue(new TypeError('network unavailable'));
    const result = expect(generate()).rejects.toBeInstanceOf(kind === '视频' ? VideoPollingPausedError : ComfyPendingError);
    await vi.waitFor(() => expect(pending()[0]?.submitted).toBe(true));
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', comfyRecoveryState: 'disconnected' });
    if (kind === '视频') {
      expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', videoTaskState: 'paused', error: undefined });
      expect(pending()[0].videoRecoveryMessage).toContain('本轮视频查询中断');
    }
    await expect(executeComfyUIGenerate(params)).rejects.toThrow('未确认结束');
    mocks.history.mockImplementation(async () => kind === '视频'
      ? json({ 'prompt-1': { status: { completed: true }, outputs: { '9': { images: [{ filename: 'out.mp4' }] } } } })
      : kind === '音频' ? completedAudio() : completed());
    await resumeComfyUINodeTask('n1');
    expect(promptCalls()).toHaveLength(1);
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
  });

  it('远端完成后保留视频任务直到调用方完成本地交付', async () => {
    configureVideo();
    const result = await executeComfyUIVideoGenerate(params);
    expect(result.url).toBe(`${task.baseUrl}/view?filename=out.mp4&subfolder=video&type=output`);
    const retained = pending()[0];
    expect(retained).toMatchObject({ taskId: 'prompt-1', videoRecoveryState: 'paused',
      comfyRecoveryState: 'save_pending', mediaRecoveryState: 'delivery_pending',
      comfyOutputFile: { filename: 'out.mp4', subfolder: 'video', type: 'output' },
    });
    expect(result.taskReceipt).toEqual({ projectId: 'p1', nodeId: 'n1', taskId: 'prompt-1', attemptId: retained.attemptId });
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBeUndefined();
    await expect(executeComfyUIVideoGenerate(params)).rejects.toThrow('未交付');
    expect(promptCalls()).toHaveLength(1);
    useAppStore.getState().updateNodeDataTransient('n1', { videoUrl: 'asset://local.mp4', status: 'success' });
    completeVideoNodeTask('n1', 'prompt-1');
    expect(pending()).toEqual([]);
  });

  it('视频结果交付不等待自动释放显存的请求返回', async () => {
    configureVideo();
    useAppStore.setState({ config: { ...useAppStore.getState().config, comfyUIUrl: 'http://127.0.0.1:8188',
      comfyMemoryPolicy: 'unload-models' } });
    const fetchBefore = mocks.fetch.getMockImplementation();
    let finishRelease = () => {};
    const release = new Promise<Response>((resolve) => { finishRelease = () => resolve(json({})); });
    mocks.fetch.mockImplementation((url: string, options?: RequestInit) =>
      url.endsWith('/free') ? release : fetchBefore?.(url, options));
    const received = vi.fn();
    const result = executeComfyUIVideoGenerate(params).then(received);
    try {
      await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith(expect.stringMatching(/\/free$/), expect.any(Object)));
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.objectContaining({
        taskReceipt: expect.objectContaining({ taskId: 'prompt-1' }),
      })));
    } finally {
      finishRelease();
      await result;
    }
  });

  it('视频已回填时完成通知同步清除暂停提示，重开项目不再恢复旧任务', async () => {
    configureVideo();
    savePendingTask({ ...task, nodeType: 'ai-video', videoRecoveryState: 'paused' });
    useAppStore.getState().updateNodeDataTransient('n1', {
      videoUrl: 'asset://local.mp4', status: 'success', videoTaskState: 'paused',
    });
    completeVideoNodeTask('n1', 'prompt-1');
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ videoUrl: 'asset://local.mp4', status: 'success', videoTaskState: undefined });
    await resumePendingTasks('p1');
    expect(useAppStore.getState().nodes[0].data.videoTaskState).toBeUndefined();
    expect(mocks.history).not.toHaveBeenCalled();
  });

  it('旧视频或旧任务的完成通知不能清除另一轮暂停任务', () => {
    configureVideo();
    savePendingTask({ ...task, taskId: 'new-prompt', nodeType: 'ai-video', videoRecoveryState: 'paused' });
    useAppStore.getState().updateNodeDataTransient('n1', { videoUrl: 'asset://previous.mp4', status: 'idle', videoTaskState: 'paused' });
    completeVideoNodeTask('n1', 'prompt-1');
    expect(pending()[0]).toMatchObject({ taskId: 'new-prompt', videoRecoveryState: 'paused' });
    expect(useAppStore.getState().nodes[0].data.videoTaskState).toBe('paused');
  });

  it('暂停、重开项目和重试沿用本轮开始时间，成功交付后结束计时', async () => {
    configureVideo();
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'loading' });
    const startedAt = useAppStore.getState().nodes[0].data.generationStartedAt!;
    await executeComfyUIVideoGenerate(params);
    vi.setSystemTime(startedAt + 60_000);
    pauseVideoNodeTask('n1', 'prompt-1');
    expect(useAppStore.getState().nodes[0].data.generationStartedAt).toBe(startedAt);
    expect(pending()[0].videoGenerationStartedAt).toBe(startedAt);

    // 模拟项目快照还未保存暂停状态，重开时从待续任务恢复同一个计时起点。
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'idle', videoTaskState: undefined });
    expect(useAppStore.getState().nodes[0].data.generationStartedAt).toBeUndefined();
    await resumePendingTasks('p1');
    expect(useAppStore.getState().nodes[0].data.generationStartedAt).toBe(startedAt);
    mocks.persist.mockImplementationOnce(async () => {
      expect(useAppStore.getState().nodes[0].data.generationStartedAt).toBe(startedAt);
      return { mediaUrl: 'asset://local.mp4', sourceUrl: 'http://comfy.test/out.mp4' };
    });
    await resumeVideoNodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.generationStartedAt).toBeUndefined();
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
  });

  it('再次生成时旧恢复节点保留原计时，新一轮重新计时', async () => {
    configureVideo();
    await executeComfyUIVideoGenerate(params);
    const startedAt = pending()[0].videoGenerationStartedAt;
    pauseVideoNodeTask('n1', 'prompt-1');
    vi.setSystemTime(startedAt! + 60_000);
    prepareVideoNodeGeneration('n1');
    const recoveryId = pending()[0].nodeId;
    expect(useAppStore.getState().nodes.find((node) => node.id === recoveryId)?.data.generationStartedAt).toBe(startedAt);
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'loading' });
    expect(useAppStore.getState().nodes.find((node) => node.id === 'n1')?.data.generationStartedAt).toBe(startedAt! + 60_000);
  });

  it('无待续任务的旧暂停标记不能让新生成继承旧计时', () => {
    configureVideo();
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'idle', videoTaskState: 'paused' });
    const startedAt = useAppStore.getState().nodes[0].data.generationStartedAt!;
    vi.setSystemTime(startedAt + 60_000);
    prepareVideoNodeGeneration('n1');
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'loading' });
    expect(useAppStore.getState().nodes[0].data.generationStartedAt).toBe(startedAt + 60_000);
  });

  it('视频下载失败保留任务，重试后落盘回填且不重复生成', async () => {
    configureVideo();
    useAppStore.getState().updateNodeDataTransient('n1', { videoUrl: 'asset://previous.mp4' });
    await executeComfyUIVideoGenerate(params);
    mocks.persist.mockRejectedValueOnce(new MediaPersistenceError('下载结果不是有效视频 /private/user/video.mp4?token=secret'));
    await resumeVideoNodeTask('n1');
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', videoRecoveryState: 'paused',
      videoRecoveryMessage: '生成媒体未能写入项目目录：下载结果不是有效视频，请检查输出格式或下载服务' });
    expect(JSON.stringify(pending())).not.toMatch(/\/private|secret/);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', videoTaskState: 'paused', error: undefined });
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('asset://previous.mp4');

    mocks.persist.mockResolvedValue({ mediaUrl: 'asset://local.mp4', sourceUrl: 'http://comfy.test/out.mp4', filePath: 'saved.mp4' });
    await resumeVideoNodeTask('n1');
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ videoUrl: 'asset://local.mp4', filePath: 'saved.mp4', status: 'success', videoTaskState: undefined });
    expect(promptCalls()).toHaveLength(1);
  });

  it('实时生成和恢复都跳过图片预览，使用正式视频的远端取件地址', async () => {
    configureVideo();
    mocks.history.mockImplementation(async () => json({ 'prompt-1': { status: { completed: true }, outputs: {
      '1': { gifs: [{ filename: 'preview.webp', type: 'output' }] },
      '2': { videos: [{ filename: 'preview.webm', type: 'temp' }] },
      '9': { gifs: [{ filename: 'final.mp4', subfolder: 'video', type: 'output' }] },
    } } }));
    const url = `${task.baseUrl}/view?filename=final.mp4&subfolder=video&type=output`;
    await expect(executeComfyUIVideoGenerate(params)).resolves.toMatchObject({
      url, taskReceipt: { projectId: 'p1', nodeId: 'n1', taskId: 'prompt-1' },
    });
    mocks.persist.mockResolvedValue({ mediaUrl: 'asset://saved.mp4', sourceUrl: url, filePath: 'saved.mp4' });
    await resumeVideoNodeTask('n1');
    expect(mocks.persist).toHaveBeenCalledWith(url, 'p1', 'ai-video', 'test', {
      mediaDownloadAccess: undefined, signal: expect.any(AbortSignal),
    });
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('asset://saved.mp4');
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
  });

  it('恢复暂停只保留受控的落盘错误，不持久化原生错误或签名地址', async () => {
    configureVideo();
    await executeComfyUIVideoGenerate(params);
    pauseVideoNodeTask('n1', 'prompt-1', new Error('/private/user/video.mp4?token=secret'));
    expect(pending()[0].videoRecoveryMessage).toBeUndefined();
    expect(JSON.stringify(pending())).not.toMatch(/\/private|secret/);
  });

  it('本轮已完成但取回失败时说明交付阶段，不把旧视频视为新任务成功', async () => {
    configureVideo();
    useAppStore.getState().updateNodeDataTransient('n1', { videoUrl: 'asset://previous.mp4' });
    await executeComfyUIVideoGenerate(params);
    mocks.persist.mockRejectedValueOnce(new Error('/private/user/video.mp4?token=secret'));
    await resumeVideoNodeTask('n1');
    expect(pending()[0].videoRecoveryMessage).toContain('本轮视频已生成，但保存或回填尚未完成');
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('asset://previous.mp4');
    expect(JSON.stringify(pending())).not.toMatch(/\/private|secret/);
    expect(promptCalls()).toHaveLength(1);
  });

  it.each(['项目', '画布 revision'])('视频下载期间%s变化时不回填，保留任务供重试', async (change) => {
    configureVideo();
    await executeComfyUIVideoGenerate(params);
    mocks.persist.mockImplementationOnce(async () => {
      if (change === '项目') useAppStore.setState({ currentProjectId: 'p2' });
      else useAppStore.getState().setCanvasRevision(useAppStore.getState().getCurrentRevision() + 1);
      return { mediaUrl: 'asset://stale.mp4', sourceUrl: 'http://comfy.test/out.mp4' };
    });
    await resumeVideoNodeTask('n1');
    expect(useAppStore.getState().nodes.find((node) => node.id === 'n1')?.data.videoUrl).toBeUndefined();
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', videoRecoveryState: 'paused' });
    expect(pending()[0].videoRecoveryMessage).toContain('画布或项目在本轮视频取回期间发生变化');
    useAppStore.setState({ currentProjectId: 'p1' });
    mocks.persist.mockResolvedValue({ mediaUrl: 'asset://fresh.mp4', sourceUrl: 'http://comfy.test/out.mp4' });
    await resumeVideoNodeTask('n1');
    expect(useAppStore.getState().nodes.find((node) => node.id === 'n1')?.data.videoUrl).toBe('asset://fresh.mp4');
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
  });

  it('重开项目直接保存原视频，重复扫描共享一次保存，history 清空也不重投', async () => {
    configureVideo();
    const { url } = await executeComfyUIVideoGenerate(params);
    const queries = mocks.history.mock.calls.length;
    mocks.history.mockRejectedValue(new Error('history 已清空'));
    let finish!: () => void;
    mocks.persist.mockImplementationOnce(async () => {
      expect(useAppStore.getState().nodes[0].data.mediaTaskStage).toBe('saving');
      await new Promise<void>((resolve) => { finish = resolve; });
      return { mediaUrl: 'asset://restored.mp4', sourceUrl: url, filePath: 'restored.mp4' };
    });
    await resumePendingTasks('p1');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await resumePendingTasks('p1');
    finish();
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'success', videoUrl: 'asset://restored.mp4' });
    expect(mocks.persist).toHaveBeenCalledOnce();
    expect(mocks.persist.mock.calls[0][0]).toBe(url);
    expect(mocks.history).toHaveBeenCalledTimes(queries);
    expect(promptCalls()).toHaveLength(1);
  });

  it('重开后自动保存失败保留视频，新生成前可分离旧任务并手动取回', async () => {
    configureVideo();
    await executeComfyUIVideoGenerate(params);
    const queries = mocks.history.mock.calls.length;
    mocks.persist.mockRejectedValueOnce(new MediaPersistenceError('磁盘空间不足'));
    await resumePendingTasks('p1');
    await vi.waitFor(() => expect(useAppStore.getState().nodes[0].data.videoTaskState).toBe('paused'));
    expect(mocks.history).toHaveBeenCalledTimes(queries);
    expect(mocks.persist).toHaveBeenCalledOnce();
    useAppStore.getState().updateNodeDataTransient('n1', { prompt: 'new prompt', seedanceRatio: '16:9' });
    prepareVideoNodeGeneration('n1');
    const recovery = useAppStore.getState().nodes.find((node) => node.id !== 'n1')!;
    expect(pending()[0]).toMatchObject({ nodeId: recovery.id, taskId: 'prompt-1' });
    expect(recovery.data).toMatchObject({ prompt: 'cat', seedanceRatio: '9:16', videoTaskState: 'paused' });
    await resumeVideoNodeTask(recovery.id);
    expect(useAppStore.getState().nodes.find((node) => node.id === recovery.id)?.data.videoUrl).toContain('out.mp4');
    expect(useAppStore.getState().nodes.find((node) => node.id === 'n1')?.data.videoUrl).toBeUndefined();
    expect(promptCalls()).toHaveLength(1);
  });

  it.each(['已停止', '取消待确认', '消息', '提交未知', '另一份已选视频'] as const)(
    '%s 的节点重开两次也不会唤醒原视频下载或覆盖画布', async (state) => {
      configureVideo();
      savePendingTask({ ...task, nodeType: 'ai-video', comfyOutputFile: { filename: 'original.mp4', type: 'output' },
        comfyRecoveryState: state === '取消待确认' ? 'cancel_pending' : 'save_pending',
        mediaRecoveryState: state === '提交未知' ? 'submit_unknown' : state === '已停止' ? 'query_paused' : 'delivery_pending',
        ...(state === '消息' ? { mediaContext: { projectId: 'p1', conversationId: 'c1', messageId: 'm1', deliveryMode: 'message' as const } } : {}) });
      if (state === '另一份已选视频') useAppStore.getState().updateNodeDataTransient('n1', { status: 'success', videoUrl: 'chosen.mp4' });
      await resumePendingTasks('p1');
      await resumePendingTasks('p1');
      expect(pending()[0]?.taskId).toBe(task.taskId);
      expect(mocks.persist).not.toHaveBeenCalled();
      expect(mocks.history).not.toHaveBeenCalled();
      expect(promptCalls()).toHaveLength(0);
      if (state === '另一份已选视频') expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('chosen.mp4');
    },
  );

  it('ComfyUI 明确失败不转成暂停，取消未确认的视频不自动查询或允许新提交', async () => {
    configureVideo();
    // 旧记录尚未识别文件，恢复仍须查询远端明确失败；新记录有文件时则直接续取。
    savePendingTask({ ...task, nodeType: 'ai-video', videoRecoveryState: 'paused' });
    mocks.history.mockImplementation(async () => json({ 'prompt-1': { status: { status_str: 'error',
      messages: [['execution_error', { exception_message: 'video encode failed' }]],
    } } }));
    await expect(resumeVideoNodeTask('n1')).rejects.toThrow('video encode failed');
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'error', error: expect.stringContaining('video encode failed') });

    savePendingTask({ ...task, nodeType: 'ai-video', videoRecoveryState: 'paused', comfyRecoveryState: 'cancel_pending' });
    const queries = mocks.history.mock.calls.length;
    await resumePendingTasks('p1');
    expect(mocks.history).toHaveBeenCalledTimes(queries);
    expect(pauseVideoNodeTask('n1', task.taskId)).toBeUndefined();
    prepareVideoNodeGeneration('n1');
    expect(useAppStore.getState().nodes).toHaveLength(1);
    await expect(executeComfyUIVideoGenerate(params)).rejects.toThrow('未确认结束');
  });

  it('取消请求失败时，原轮询退出不会清理任务；可再次终止', async () => {
    mocks.history.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }));
    mocks.cancel.mockResolvedValue(json({}, 503));
    const running = expect(executeComfyUIGenerate(params)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(mocks.history).toHaveBeenCalled());
    await expect(cancelComfyUINodeTask('n1')).rejects.toThrow('503');
    await running;
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', comfyRecoveryState: 'cancel_pending' });
    mocks.cancel.mockResolvedValue(json({ cancelled: true }));
    await cancelComfyUINodeTask('n1');
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
  });

  it('重开项目保留取消未确认状态，不自动提交或再次取消', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'cancel_pending' });
    await resumePendingTasks('p1');
    expect(pending()[0].comfyRecoveryState).toBe('cancel_pending');
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'error', error: expect.stringContaining('取消尚未确认') });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('重开项目能恢复断线错误节点，已结束任务正常清理', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'disconnected' });
    useAppStore.getState().updateNodeDataTransient('n1', { status: 'error', error: '连接中断' });
    await resumePendingTasks('p1');
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
    expect(promptCalls()).toHaveLength(0);
  });

  it('明确执行失败应清理记录，不标记为连接中断', async () => {
    mocks.history.mockResolvedValue(json({ 'prompt-1': { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'bad model' }]] } } }));
    await expect(executeComfyUIGenerate(params)).rejects.toThrow('bad model');
    expect(pending()).toEqual([]);
  });

  it('确认队列与历史都不存在时清理任务', async () => {
    mocks.history.mockImplementation(async () => json({}));
    const result = expect(executeComfyUIGenerate(params)).rejects.toThrow('找不到该任务');
    await vi.waitFor(() => expect(mocks.history).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(9_000);
    await result;
    expect(pending()).toEqual([]);
  });

  it('查询一小时到期是可恢复状态，不宣称远端失败', async () => {
    mocks.history.mockImplementation(async () => json({ 'prompt-1': {} }));
    const result = expect(pollComfyHistory(task.baseUrl, task.taskId, 'test-timeout', () => null)).rejects.toBeInstanceOf(ComfyPendingError);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await result;
  });

  it('history 已有输出但状态未完成时继续等待终态', async () => {
    let historyCalls = 0;
    mocks.history.mockImplementation(async () => {
      historyCalls += 1;
      return historyCalls === 1
        ? json({ 'prompt-1': { status: { completed: false }, outputs: { '9': { images: [{ filename: 'preview.png' }] } } } })
        : completed();
    });
    const result = executeComfyUIGenerate(params);
    await vi.waitFor(() => expect(historyCalls).toBe(1));
    let settled = false;
    void result.finally(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toMatchObject({ url: expect.stringContaining('out.png') });
  });

  it('兼容没有 status 字段的旧版终态 history', async () => {
    mocks.history.mockResolvedValue(json({
      'prompt-1': { outputs: { '9': { images: [{ filename: 'legacy.png' }] } } },
    }));
    await expect(executeComfyUIGenerate(params)).resolves.toMatchObject({
      url: expect.stringContaining('legacy.png'),
    });
  });

  it('旧控制器清理和延迟取消回执不能删除新任务', async () => {
    const oldSignal = registerNodePolling('n1');
    const newSignal = registerNodePolling('n1');
    expect(oldSignal.aborted).toBe(true);
    expect(cleanupNodePolling('n1', oldSignal)).toBe(false);
    savePendingTask(task);
    let finishCancel!: (response: Response) => void;
    mocks.cancel.mockImplementation(() => new Promise<Response>((resolve) => { finishCancel = resolve; }));
    const cancel = cancelComfyUINodeTask('n1');
    await vi.waitFor(() => expect(mocks.cancel).toHaveBeenCalledOnce());
    savePendingTask({ ...task, taskId: 'prompt-new' });
    finishCancel(json({ cancelled: true }));
    await cancel;
    expect(newSignal.aborted).toBe(true);
    expect(pending()[0].taskId).toBe('prompt-new');
  });

  it('下载期间切换项目不回写画布，原项目任务仍可恢复', async () => {
    savePendingTask({ ...task, comfyRecoveryState: 'disconnected' });
    mocks.persist.mockImplementation(async (url: string) => {
      useAppStore.setState({ currentProjectId: 'p2' });
      return { mediaUrl: url, sourceUrl: url };
    });
    await resumeComfyUINodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.status).toBe('loading');
    expect(useAppStore.getState().nodes[0].data.imageUrl).toBeUndefined();
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', comfyRecoveryState: 'save_pending' });
    useAppStore.setState({ currentProjectId: 'p1' });
    mocks.history.mockImplementation(async () => completed());
    mocks.persist.mockImplementation(async (url: string) => ({ mediaUrl: url, sourceUrl: url }));
    await resumeComfyUINodeTask('n1');
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
    expect(promptCalls()).toHaveLength(0);
  });

  it('取消后迟到的 history 成功响应不能作为成功结果返回', async () => {
    const controller = new AbortController();
    mocks.history.mockImplementation(async () => {
      controller.abort();
      return completed();
    });
    await expect(pollComfyHistory(task.baseUrl, task.taskId, 'timeout', () => ({ url: 'out' }), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('已取消的生成请求不会替换同节点活跃的轮询登记', async () => {
    const active = registerNodePolling('n1');
    const reason = new DOMException('caller stopped', 'AbortError');

    await expect(executeComfyUIGenerate(params, AbortSignal.abort(reason))).rejects.toBe(reason);

    expect(active.aborted).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
    expect(cleanupNodePolling('n1', active)).toBe(true);
  });

  it('调用方取消视频查询后保留原回执，续查使用同一个任务 ID', async () => {
    configureVideo();
    const controller = new AbortController();
    mocks.history.mockImplementationOnce(async () => {
      controller.abort();
      return completedVideo();
    });

    await expect(executeComfyUIVideoGenerate(params, controller.signal)).rejects.toBeInstanceOf(VideoPollingPausedError);
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'disconnected', videoRecoveryState: 'paused' });

    await resumeComfyUINodeTask('n1');

    expect(mocks.history.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([`/history/${task.taskId}`, `/history/${task.taskId}`]);
    expect(promptCalls()).toHaveLength(1);
    expect(pending()).toEqual([]);
  });
});

describe('ComfyUI 文本原任务恢复', () => {
  it('保存最终 SaveText ID 并保留交付回执；续取不再 POST，也不下载文本文件', async () => {
    configureText();
    const result = await executeComfyUITextGenerate(params);
    expect(result).toEqual({ text: '最终生成文本\n第二行', comfyTaskId: task.taskId });
    const retained = pending()[0];
    expect(retained).toMatchObject({ nodeType: 'ai-text', taskId: task.taskId,
      comfyTextOutputNodeIds: ['9'], comfyRecoveryState: 'save_pending' });
    expect(JSON.stringify(retained)).not.toMatch(/最终生成文本|第二行|class_type|输入展示/);
    await resumeComfyUINodeTask('n1');
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ output: result.text, status: 'success' });
    expect(pending()).toEqual([]);
    expect(promptCalls()).toHaveLength(1);
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).includes('/view'))).toBe(false);
    const history = await getNodeHistoryEntries('p1', 'n1');
    expect(history.find((entry) => entry.params?.comfyTextAttemptId === retained.attemptId))
      .toMatchObject({ nodeType: 'ai-text', output: result.text, status: 'success' });
  });

  it('续取只用提交时的服务端和最终输出 ID，工作流改动不改读输入展示', async () => {
    configureText();
    savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9'], attemptId: 'text-original-server' });
    useAppStore.setState({ config: { ...useAppStore.getState().config, comfyUIUrl: 'http://new-comfy.test:8188' },
      workflows: [{ id: 'wf-1', name: 'changed', category: 'ai-text', createdAt: 1, fileName: 'changed.json',
        fileContent: JSON.stringify({ '1': { class_type: 'SaveText', inputs: {} } }) }] });
    await resumeComfyUINodeTask('n1');
    expect(mocks.history).toHaveBeenCalledWith(`${task.baseUrl}/history/${task.taskId}`, expect.any(Object));
    expect(useAppStore.getState().nodes[0].data.output).toBe('最终生成文本\n第二行');
    expect(pending()).toEqual([]);
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(promptCalls()).toHaveLength(0);
  });

  it.each(['缺少提交时输出节点', '仅输入展示', '仅文本文件'] as const)('%s 保留原任务并明确输出不兼容，不按图片保存', async (scenario) => {
    configureText();
    savePendingTask({ ...task, nodeType: 'ai-text', attemptId: `text-unavailable-${scenario}`,
      ...(scenario === '缺少提交时输出节点' ? {} : { comfyTextOutputNodeIds: ['9'] }) });
    mocks.history.mockImplementation(async () => json({ 'prompt-1': { status: { completed: true }, outputs:
      scenario === '仅文本文件' ? { '9': { files: [{ filename: 'answer.txt', type: 'output' }] } }
        : { '1': { text: ['不能当作最终结果'] } },
    } }));
    await resumeComfyUINodeTask('n1');
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'output_unavailable' });
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ output: '原有文本', error: COMFY_TEXT_OUTPUT_UNAVAILABLE_MESSAGE });
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).includes('/view'))).toBe(false);
    expect(promptCalls()).toHaveLength(0);
  });

  it('历史未耐久保存时不回填或清回执，重试只取回原文本', async () => {
    configureText();
    const receipt = savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9'], attemptId: 'text-durable-retry' });
    const record = useAppStore.getState().recordOutputHistory;
    const failedWrite = vi.fn<typeof record>().mockRejectedValueOnce(new Error('storage full'));
    useAppStore.setState({ recordOutputHistory: failedWrite });
    try {
      await resumeComfyUINodeTask('n1');
      expect(failedWrite).toHaveBeenCalledWith('n1', expect.objectContaining({ output: '最终生成文本\n第二行' }), true, receipt);
      expect(useAppStore.getState().nodes[0].data.output).toBe('原有文本');
      expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'save_pending', mediaRecoveryState: 'delivery_pending' });
    } finally { useAppStore.setState({ recordOutputHistory: record }); }
    await resumeComfyUINodeTask('n1');
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.output).toBe('最终生成文本\n第二行');
    expect(promptCalls()).toHaveLength(0);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('历史成功后画布变化仍保留原任务，再续取复用同一条耐久历史', async () => {
    configureText();
    const receipt = savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9'], attemptId: 'text-durable-stale' });
    const record = useAppStore.getState().recordOutputHistory;
    useAppStore.setState({ recordOutputHistory: async (...args) => {
      await record(...args);
      useAppStore.getState().setCanvasRevision(useAppStore.getState().getCurrentRevision() + 1);
    } });
    try { await resumeComfyUINodeTask('n1'); }
    finally { useAppStore.setState({ recordOutputHistory: record }); }
    expect(useAppStore.getState().nodes[0].data.output).toBe('原有文本');
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'save_pending' });
    await resumeComfyUINodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.output).toBe('最终生成文本\n第二行');
    expect(pending()).toEqual([]);
    const history = await getNodeHistoryEntries('p1', 'n1');
    expect(history.filter((entry) => entry.params?.comfyTextAttemptId === receipt.attemptId)).toHaveLength(1);
    expect(promptCalls()).toHaveLength(0);
  });

  it.each(['项目', '画布 revision', '节点类型', 'attempt'] as const)('查询期间%s改变时迟到文本不能覆盖新状态', async (change) => {
    configureText();
    savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9'], attemptId: `text-stale-${change}` });
    mocks.history.mockImplementationOnce(async () => {
      if (change === '项目') useAppStore.setState({ currentProjectId: 'p2' });
      else if (change === '画布 revision') useAppStore.getState().setCanvasRevision(useAppStore.getState().getCurrentRevision() + 1);
      else if (change === '节点类型') useAppStore.getState().updateNodeDataTransient('n1', { type: 'ai-image', output: '新图片状态' });
      else savePendingTask({ ...task, nodeType: 'ai-text', taskId: 'new-text-task', comfyTextOutputNodeIds: ['9'], attemptId: 'new-text-attempt' });
      return completedText();
    });
    await resumeComfyUINodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.output).toBe(change === '节点类型' ? '新图片状态' : '原有文本');
    expect(pending()[0].taskId).toBe(change === 'attempt' ? 'new-text-task' : task.taskId);
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(promptCalls()).toHaveLength(0);
  });

  it('查询中停止本地等待后不回填迟到文本，也不清除原任务', async () => {
    configureText();
    savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9'], attemptId: 'text-cancel' });
    mocks.history.mockImplementationOnce(async () => {
      cancelNodePolling('n1', true);
      return completedText();
    });
    await resumeComfyUINodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.output).toBe('原有文本');
    expect(pending()[0].taskId).toBe(task.taskId);
    expect(promptCalls()).toHaveLength(0);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('文本超出应用读取预算不截断或丢弃回执', async () => {
    configureText();
    savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9'], attemptId: 'text-budget' });
    mocks.history.mockImplementation(async () => completedText('x'.repeat(2 * 1024 * 1024 + 1)));
    await resumeComfyUINodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.output).toBe('原有文本');
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyRecoveryState: 'save_pending', mediaRecoveryState: 'delivery_pending' });
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(promptCalls()).toHaveLength(0);
  });

  it('只为本地文本任务保存非空唯一输出 ID，不给媒体任务继承文本选择器', () => {
    savePendingTask({ ...task, nodeType: 'ai-text', comfyTextOutputNodeIds: ['9', '', '9', 5] as unknown as string[] });
    expect(pending()[0].comfyTextOutputNodeIds).toEqual(['9']);
    savePendingTask({ ...task, comfyTextOutputNodeIds: ['9'] });
    expect(pending()[0].comfyTextOutputNodeIds).toBeUndefined();
  });
});

describe.each([401, 403] as const)('ComfyUI 查询鉴权失败 HTTP %i', (status) => {
  it.each(['history', 'queue'] as const)('%s 首次拒绝就暂停查询，不消耗网络抖动重试预算', async (endpoint) => {
    mocks.history.mockImplementation(async () => json({}, endpoint === 'history' ? status : 200));
    mocks.queue.mockImplementation(async () => json({ detail: '/private?token=secret' }, status));
    await expect(pollComfyHistory(task.baseUrl, task.taskId, 'timeout', () => null))
      .rejects.toMatchObject({ name: 'ComfyQueryAuthorizationError', status });
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(mocks.queue).toHaveBeenCalledTimes(endpoint === 'queue' ? 1 : 0);
    expect(promptCalls()).toHaveLength(0);
  });

  it.each([
    { kind: '图片', nodeType: 'ai-image', generate: () => executeComfyUIGenerate(params), complete: completed },
    { kind: '视频', nodeType: 'ai-video', generate: () => executeComfyUIVideoGenerate(params), complete: completedVideo },
    { kind: '音频', nodeType: 'ai-audio', generate: () => executeComfyUIAudioGenerate(params), complete: completedAudio },
  ] as const)('$kind 正常生成保留原任务与固定原因，重新进项目不盲目查询，修复后只续取', async ({ nodeType, generate, complete }) => {
    if (nodeType === 'ai-video') configureVideo();
    else useAppStore.getState().updateNodeDataTransient('n1', { type: nodeType });
    mocks.history.mockImplementation(async () => json({ detail: '/private?token=secret' }, status));
    await expect(generate()).rejects.toThrow(`HTTP ${status}`);
    expect(pending()[0]).toMatchObject({ taskId: 'prompt-1', submitted: true,
      comfyRecoveryState: 'disconnected', comfyQueryHttpStatus: status });
    expect(JSON.stringify(pending())).not.toMatch(/private|secret/);
    expect(mocks.history).toHaveBeenCalledTimes(1);
    await resumePendingTasks('p1');
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('paused');
    mocks.history.mockImplementation(async () => complete());
    await resumeComfyUINodeTask('n1');
    expect(promptCalls()).toHaveLength(1);
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
  });

  it.each(['ai-image', 'ai-video', 'ai-audio'] as const)('%s 手动续查再次拒绝时保留原因和原任务', async (nodeType) => {
    if (nodeType === 'ai-video') configureVideo();
    else useAppStore.getState().updateNodeDataTransient('n1', { type: nodeType });
    savePendingTask({ ...task, nodeType });
    mocks.history.mockImplementation(async () => json({}, status));
    await resumeComfyUINodeTask('n1');
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyQueryHttpStatus: status,
      mediaRecoveryState: 'query_paused' });
    expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('paused');
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(promptCalls()).toHaveLength(0);
    await resumePendingTasks('p1');
    expect(mocks.history).toHaveBeenCalledTimes(1);
  });

  it('鉴权错误继承可恢复类别，并只持久化有限状态码', () => {
    const error = new ComfyQueryAuthorizationError(status);
    expect(error).toBeInstanceOf(ComfyPendingError);
    savePendingTask({ ...task, comfyQueryHttpStatus: status });
    expect(pending()[0].comfyQueryHttpStatus).toBe(status);
    savePendingTask({ ...task, comfyQueryHttpStatus: { body: '/private?token=secret' } as unknown as 401 });
    expect(pending()[0].comfyQueryHttpStatus).toBeUndefined();
    expect(JSON.stringify(pending())).not.toMatch(/private|secret/);
  });

  it('共用续查入口向调用方保留鉴权原因，不会把仍保留的任务当成交付成功', async () => {
    savePendingTask(task);
    mocks.history.mockImplementation(async () => json({}, status));
    await expect(resumeMediaNodeTask('n1')).rejects.toThrow(`HTTP ${status}`);
    expect(pending()[0]).toMatchObject({ taskId: task.taskId, comfyQueryHttpStatus: status });
    expect(promptCalls()).toHaveLength(0);
  });
});
