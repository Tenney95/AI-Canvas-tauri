/** 即梦原任务查询与有序产物交付。 */
import { expect, it, vi } from 'vitest';
import { queryDreaminaResult } from '../../src/services/dreaminaResult';
import { generateDreaminaImage, generateDreaminaVideo } from '../../src/services/dreaminaService';
import { useAppStore } from '../../src/store/useAppStore';
import { executeGeneration } from '../../src/services/generationService';
import { completeMediaNodeTask, getPendingTasksForProject, prepareMediaNodeGeneration, resumeMediaNodeTask } from '../../src/services/pollManager';
import * as files from '../../src/services/fileService';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((path: string) => `asset://local${path}`),
}));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  ...tauri,
}));

const submitId = 'dreamina-original-result-fixture';
const results = {
  status: 'success',
  outputs: [
    { localPath: '/cache/first.mp4', url: 'https://files.example/remote-first.mp4' },
    { localPath: '', url: 'https://files.example/second.mp4' },
    { localPath: '/cache/third.mp4', url: '' },
  ],
};

it('submits a video once and reads the task ID returned by the same submission', async () => {
  const originalId = `dreamina-${crypto.randomUUID()}`;
  tauri.invoke.mockResolvedValueOnce({ submitId: originalId }).mockResolvedValueOnce(results);

  await expect(generateDreaminaVideo({ model: 'dreamina/seedance2.5', prompt: '生成视频', references: [] }))
    .resolves.toEqual({ url: 'asset://local/cache/first.mp4' });
  expect(tauri.invoke.mock.calls).toEqual([
    ['dreamina_generate', { params: expect.objectContaining({ kind: 'text2video' }) }],
    ['dreamina_query_result', { submitId: originalId }],
  ]);
});

it('queries the original submitId, prefers a local result and keeps the original output order', async () => {
  tauri.invoke.mockResolvedValueOnce(results);

  await expect(queryDreaminaResult(submitId)).resolves.toEqual([
    'asset://local/cache/first.mp4',
    'https://files.example/second.mp4',
    'asset://local/cache/third.mp4',
  ]);
  expect(tauri.invoke.mock.calls).toEqual([['dreamina_query_result', { submitId }]]);
});

it('can return only the first output for callers that display a single result', async () => {
  tauri.invoke.mockResolvedValueOnce(results);

  await expect(queryDreaminaResult(submitId, { firstOnly: true })).resolves.toEqual(['asset://local/cache/first.mp4']);
  expect(tauri.invoke.mock.calls).toEqual([['dreamina_query_result', { submitId }]]);
});

it('uses the caller’s safe message for confirmed task failure', async () => {
  tauri.invoke.mockResolvedValueOnce({ status: 'failed', outputs: [], failReason: 'supplier detail' });

  await expect(queryDreaminaResult(submitId, { failureMessage: '原转场任务已失败' }))
    .rejects.toMatchObject({ name: 'PollTaskFailedError', message: '原转场任务已失败' });
  expect(tauri.invoke.mock.calls).toEqual([['dreamina_query_result', { submitId }]]);
});

it('ignores the late result after canceling the local wait and can query the same original ID again', async () => {
  let settleQuery!: (value: typeof results) => void;
  tauri.invoke.mockImplementationOnce(() => new Promise<typeof results>((resolve) => { settleQuery = resolve; }));
  const controller = new AbortController();
  const pending = queryDreaminaResult(submitId, { signal: controller.signal });
  await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledOnce());
  const canceled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await canceled;
  settleQuery(results);
  expect(tauri.convertFileSrc).not.toHaveBeenCalled();
  tauri.invoke.mockResolvedValueOnce(results);

  await expect(queryDreaminaResult(submitId, { firstOnly: true })).resolves.toEqual(['asset://local/cache/first.mp4']);
  expect(tauri.convertFileSrc).toHaveBeenCalledExactlyOnceWith('/cache/first.mp4');
  expect(tauri.invoke.mock.calls).toEqual([
    ['dreamina_query_result', { submitId }],
    ['dreamina_query_result', { submitId }],
  ]);
});

function legacyNode(type: 'ai-image' | 'ai-video' = 'ai-image') {
  localStorage.removeItem('ai_canvas_pending_tasks');
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'legacy', projectLoadStatus: 'ready', projectExecutionContext: undefined,
    recordOutputHistory: vi.fn(), showToast: vi.fn(),
    projects: [{ id: 'legacy', name: '旧项目', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id: 'n', type, position: { x: 0, y: 0 }, data: { type, role: 'generator', label: '即梦', prompt: '花园',
      provider: 'dreamina', model: type === 'ai-image' ? 'dreamina/4.0' : 'dreamina/seedance2.5' } }] });
  return () => getPendingTasksForProject('legacy');
}

const imageArgs = { nodeId: 'n', model: 'dreamina/4.0', prompt: '花园', imageUrls: [] };
const imageReply = { status: 'success', outputs: [{ localPath: '', url: 'https://files.example/first.png' }] };

it('旧项目保存失败保留原 CLI 回执，继续保存只续查一次，无第二次生成', async () => {
  const tasks = legacyNode();
  const persist = vi.spyOn(files, 'persistMediaUrlToProjectData')
    .mockRejectedValueOnce(new Error('disk full'))
    .mockResolvedValue({ mediaUrl: 'asset://local/saved.png', filePath: 'saved.png', sourceUrl: imageReply.outputs[0].url });
  tauri.invoke.mockResolvedValueOnce({ submitId }).mockResolvedValueOnce(imageReply).mockResolvedValueOnce(imageReply);
  try {
    expect((await executeGeneration('n')).success).toBe(false);
    expect(tasks()[0]).toMatchObject({ taskId: submitId, mediaRecoveryState: 'delivery_pending' });
    expect((await executeGeneration('n')).success).toBe(false);
    await resumeMediaNodeTask('n');
    expect(useAppStore.getState().nodes[0].data.imageUrl).toBe('asset://local/saved.png');
    expect(tasks()).toHaveLength(0);
    expect(tauri.invoke.mock.calls.map(([command]) => command)).toEqual(['dreamina_generate', 'dreamina_query_result', 'dreamina_query_result']);
  } finally { persist.mockRestore(); }
});

it('旧项目本地停止等待，迟到的 CLI 回执只能转为原任务待查询', async () => {
  const tasks = legacyNode();
  let finish!: (value: { submitId: string }) => void;
  tauri.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const controller = new AbortController();
  const result = generateDreaminaImage(imageArgs, controller.signal);
  await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledOnce());
  controller.abort();
  await expect(result).rejects.toMatchObject({ reason: 'submit_unknown' });
  expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
  finish({ submitId });
  await vi.waitFor(() => expect(tasks()[0]).toMatchObject({ taskId: submitId, submitted: true, mediaRecoveryState: 'query_paused' }));
  expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('paused');
  expect(tauri.invoke).toHaveBeenCalledOnce();
});

it('旧视频收到结果后仍需交付确认，即梦没有远端 ID 时禁止重新生成', async () => {
  const tasks = legacyNode('ai-video');
  const args = { nodeId: 'n', model: 'dreamina/seedance2.5', prompt: '生成视频', references: [] };
  tauri.invoke.mockResolvedValueOnce({ submitId }).mockResolvedValueOnce(results);
  const result = await generateDreaminaVideo(args);
  expect(result.taskReceipt).toMatchObject({ taskId: submitId });
  expect(tasks()[0]).toMatchObject({ taskId: submitId, mediaRecoveryState: 'delivery_pending' });
  completeMediaNodeTask(result.taskReceipt!);
  expect(tasks()).toHaveLength(0);
  tauri.invoke.mockResolvedValueOnce({ submitId: '' });
  await expect(generateDreaminaVideo(args)).rejects.toMatchObject({ reason: 'submit_unknown' });
  expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
  expect(tauri.invoke).toHaveBeenCalledTimes(3);
});

it('原图片提交前租约已失效不运行 CLI，明确失败解除回执', async () => {
  const tasks = legacyNode();
  await expect(generateDreaminaImage({ ...imageArgs, beforeSubmit: () => { throw new Error('已失效'); } })).rejects.toThrow('已失效');
  expect(tasks()).toHaveLength(0);
  expect(tauri.invoke).not.toHaveBeenCalled();
  tauri.invoke.mockResolvedValueOnce({ submitId }).mockResolvedValueOnce({ status: 'failed', outputs: [], failReason: 'rejected' });
  await expect(generateDreaminaImage(imageArgs)).rejects.toMatchObject({ name: 'PollTaskFailedError' });
  expect(tasks()).toHaveLength(0);
});
