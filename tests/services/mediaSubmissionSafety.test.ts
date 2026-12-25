import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PluginMediaRecovery from '../../src/components/nodes/shared/PluginMediaRecovery';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateImageStandardBatch } from '../../src/services/ai/providers/standardImage';
import { batchExecuteNodes, previewBatchImageJobs } from '../../src/services/ai/batchExecute';
import { executeGeneration } from '../../src/services/generationService';
import { generateShotlistFrames } from '../../src/services/shotlistFrameService';
import { executePluginUiHostEffect } from '../../src/services/plugins/pluginRuntime';
import { pluginMediaUrl } from '../../src/services/plugins/pluginModelDelivery';
import { captureLegacyCanvasContext } from '../../src/services/projectExecutionContext';
import { plugin } from './plugins/pluginRuntime/pluginFixtures';
import { useAppStore } from '../../src/store/useAppStore';
import { mediaSubmissionIds } from '../../src/services/ai/mediaTaskReceipt';
import { queryApimartImageResult } from '../../src/services/ai/apimartImageResult';
import { queryApimartVideoResult } from '../../src/services/ai/apimartVideoResult';
import { queryApimartMusicTask } from '../../src/services/ai/apimartAudio';
import { queryCompatibleMediaTask } from '../../src/services/ai/asyncMediaResult';
import { generateApimartImagesBatch } from '../../src/services/ai/apimartGen';
import { pollRunningHubTask, queryLegacyApimartAudioResult } from '../../src/services/pollManagerQueries';
import { generateAudio } from '../../src/services/ai/generateAudio';
import { runConfiguredModelProtocol } from '../../src/services/ai/modelProtocolRuntime';
import { getPendingTasksForProject, prepareMediaNodeGeneration, resumeMediaNodeTask, discardMediaTask, savePendingTask } from '../../src/services/pollManager';

const io = vi.hoisted(() => ({ request: vi.fn(), save: vi.fn(), bill: vi.fn() }));
vi.mock('../../src/services/billing/volcengineBillingService', async (original) => ({
  ...await original<typeof import('../../src/services/billing/volcengineBillingService')>(),
  createBillingRun: vi.fn(async () => null), updateBillingRun: io.bill,
}));
vi.mock('../../src/services/ai/httpTransport', async (original) => ({
  ...await original<typeof import('../../src/services/ai/httpTransport')>(), corsSafeFetch: io.request,
}));
vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(), persistMediaUrlToProjectData: io.save,
}));

const projectId = 'media-project';
const baseUrl = 'https://mock.example/v1';
const connection = { name: 'Test', apiKey: 'test-key', baseUrl };
const pending = () => getPendingTasksForProject(projectId);
const png = (id: string) => `https://mock.example/${id}.png`;
const img = (id: string, batchCount = 1) => ({
  id, type: 'ai-image', position: { x: 0, y: 0 },
  data: { type: 'ai-image' as const, role: 'generator' as const, status: 'idle' as const, label: '图片',
    provider: 'general', model: 'general/model', prompt: '猫在花园里', batchCount },
});
beforeEach(() => {
  localStorage.removeItem('ai_canvas_pending_tasks');
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready', projectExecutionContext: undefined,
    recordOutputHistory: vi.fn(), showToast: vi.fn(),
    projects: [{ id: projectId, name: '测试', createdAt: 1, updatedAt: 1 }], nodes: [img('n')],
    config: { ...useAppStore.getState().config, providers: { compat: connection, apimart: connection, volcengine: connection },
      generalModels: [{ id: 'model', providerConfigId: 'compat', category: 'image', modelId: 'test-image', name: '测试' }] } });
  io.bill.mockReset().mockResolvedValue(null);
  io.request.mockReset().mockImplementation(async () => Response.json({ data: [{ url: png('a') }] }));
  io.save.mockReset().mockImplementation(async (url: string) => ({
    mediaUrl: url.replace('https://mock.example', 'asset://localhost'), sourceUrl: url, filePath: new URL(url).pathname.slice(1),
  }));
});

describe('远端任务身份', () => {
  it('兼容不同包装的去重任务号，拒绝同项冲突和携带凭据的值', () => {
    expect(mediaSubmissionIds({ task_id: 'x', data: [{ taskId: 'x' }, { task_id: 'y' }] })).toEqual(['x', 'y']);
    expect(mediaSubmissionIds({ data: { taskId: 5 } })).toEqual(['5']);
    expect(() => mediaSubmissionIds({ data: { task_id: 'x', taskId: 'y' } })).toThrow('不一致');
    expect(() => mediaSubmissionIds({ task_id: 'task-key' }, 'key')).toThrow('无效');
  });

  const args = ['test-key', baseUrl, 'original'] as const;
  const opts = { maxDuration: 500 };
  const queries = {
    image: () => queryApimartImageResult(...args, opts),
    video: () => queryApimartVideoResult(...args, opts),
    music: () => queryApimartMusicTask(...args, opts),
    oldAudio: () => queryLegacyApimartAudioResult(...args, 500, new AbortController().signal),
    runninghub: () => pollRunningHubTask(...args, new AbortController().signal),
    images: () => queryCompatibleMediaTask(...args, 'images', opts),
    videos: () => queryCompatibleMediaTask(...args, 'videos', opts),
    audios: () => queryCompatibleMediaTask(...args, 'audios', opts),
  };
  it.each(Object.entries(queries))('%s 不接收错号的结果或终态', async (_, query) => {
    for (const response of [{ data: { task_id: 'other', status: 'failed' } },
      { taskId: 'other', data: { task_id: 'original', status: 'completed', result: { images: [{ url: png('other') }] } } }]) {
      io.request.mockResolvedValueOnce(Response.json(response));
      await expect(query()).rejects.toThrow('原任务 ID 不一致');
    }
    expect(io.request).toHaveBeenCalledTimes(2);
  });
  it('旧回包可省略任务号，候选资源 id 不当作任务号，查询路径只编码一次', async () => {
    io.request.mockResolvedValueOnce(Response.json({ data: { status: 'completed', result: { images: [{ id: 'resource', url: png('a') }] } } }));
    expect(await queryApimartImageResult('test-key', baseUrl, 'task/1', opts)).toEqual([png('a')]);
    expect(io.request.mock.calls[0][0]).toContain('/tasks/task%2F1?');
  });
  it('两次计划内提交分别返回内外层 ID，只查询一次各自任务，顺序不变', async () => {
    const ids = ['A', 'B'];
    io.request.mockImplementation(async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        const id = ids.shift();
        return Response.json({ task_id: id, data: [{ task_id: id }] });
      }
      const id = new URL(url).pathname.split('/').at(-1)!;
      return Response.json({ data: { task_id: id, status: 'completed', result: { images: [{ url: png(id) }] } } });
    });
    const batch = await generateApimartImagesBatch('test-key', baseUrl, 'gpt-image-2', '猫', '2K', '1:1',
      { width: 1024, height: 1024 }, [], 2, 'n');
    expect(io.request).toHaveBeenCalledTimes(4);
    expect(pending()[0].taskIds).toEqual(['A', 'B']);
    expect(batch.results.map((item) => item.url)).toEqual([png('A'), png('B')]);
  });
});

describe('生成前占用和计划内提交', () => {
  const standard = { apiKey: 'test-key', baseUrl, modelName: 'test-image', prompt: '猫',
    dimensions: { width: 1024, height: 1024 }, providerConfigId: 'compat' };
  it.each([400, 422, 429, 500])('批量请求 HTTP %s 不拆单重发', async (status) => {
    io.request.mockImplementation(async () => Response.json({ error: 'invalid n' }, { status }));
    await expect(generateImageStandardBatch(standard, 4)).rejects.toThrow();
    expect(io.request).toHaveBeenCalledOnce();
  });
  it.each([undefined, 'cccapi'] as const)('标准接口 %s 在提交前校验租约', async (asyncTaskProvider) => {
    const beforeSubmit = vi.fn(() => { throw new Error('过期'); });
    await expect(generateImageStandardBatch({ ...standard, asyncTaskProvider, beforeSubmit, nodeId: 'n' }, 4))
      .rejects.toThrow('过期');
    expect(beforeSubmit).toHaveBeenCalledOnce();
    expect(io.request).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
  });
  it.each([true, false])('串行子项回执未知时，单击源和多选仅源均不能重新提交（有独立分组 %s）', async (grouped) => {
    const source = img('first', 4), child = img('second');
    const grouping = grouped ? { sequentialImageBatchId: 'image-batch-first' } : {};
    Object.assign(source.data, grouping, { batchGroupId: 'native-media-batch-operation', imageUrl: 'asset://localhost/first.png', status: 'success' });
    Object.assign(child.data, grouping, { batchGroupId: 'image-batch-first', label: '图片 2', mediaTaskState: 'submit_unknown' });
    useAppStore.setState({ nodes: [source, child] });
    const store = useAppStore.getState();
    expect(previewBatchImageJobs(['first'], store)).toBe(0);
    await expect(executeGeneration('first')).resolves.toMatchObject({ success: false, message: expect.stringContaining('未重新生成') });
    await expect(batchExecuteNodes(['first'], store.nodes, [], store)).resolves.toEqual({ ok: 0, fail: 0, skipped: 1 });
    expect(io.request).not.toHaveBeenCalled();
    expect(useAppStore.getState().nodes).toEqual([source, child]);
  });

  it('多选四个成品只发四个单张请求，保留源数量；另一个未生成的节点按设定预估', async () => {
    const results = Array.from({ length: 4 }, (_, i) => {
      const node = img('result' + i, i ? 1 : 4);
      Object.assign(node.data, { batchGroupId: 'image-batch-test', status: 'success', imageUrl: 'asset://localhost/test' + i + '.png' });
      return node;
    });
    useAppStore.setState({ nodes: [...results, img('fresh', 4)] });
    const store = useAppStore.getState();
    const ids = results.map((node) => node.id);
    expect(previewBatchImageJobs([...ids, 'fresh'], store)).toBe(8);
    expect(previewBatchImageJobs([...ids, ids[0]], store)).toBe(4);
    await expect(batchExecuteNodes([...ids, ids[0]], store.nodes, [], store)).resolves.toEqual({ ok: 4, fail: 0, skipped: 0 });
    expect(io.request.mock.calls.map(([, init]) => JSON.parse(init.body).n ?? 1)).toEqual([1, 1, 1, 1]);
    expect(useAppStore.getState().nodes.find((node) => node.id === ids[0])?.data.batchCount).toBe(4);
  });

  it('缺图只暂停依赖路径，独立分支完成，未补发', async () => {
    useAppStore.setState({ nodes: [img('n', 4), img('child'), img('free')], edges: [{ id: 'e', source: 'n', target: 'child' }] });
    const store = useAppStore.getState();
    await expect(batchExecuteNodes(['n', 'child', 'free'], store.nodes, store.edges, store))
      .resolves.toEqual({ ok: 1, partial: 1, fail: 0, skipped: 1 });
    expect(io.request.mock.calls.map(([, init]) => JSON.parse(init.body).n ?? 1).sort()).toEqual([1, 4]);
    expect(useAppStore.getState().nodes.find((node) => node.id === 'child')?.data.imageUrl).toBeUndefined();
  });

  it('请求四张只返回一张，保存已有结果，明确报告缺口，不补发', async () => {
    useAppStore.setState({ nodes: [img('n', 4)] });
    const result = await executeGeneration('n');
    expect(io.request).toHaveBeenCalledOnce();
    expect(JSON.parse(io.request.mock.calls[0][1].body).n).toBe(4);
    expect(io.save).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ success: false, message: expect.stringContaining('3 张未返回') });
    expect(useAppStore.getState().nodes.filter((node) => node.data.imageUrl)).toHaveLength(1);
    expect(pending()).toEqual([]);
  });
  it.each(['preparing', 'submitted', 'saving'])('同一节点 %s 拒绝重入，不阻塞不同节点', async (phase) => {
    useAppStore.setState({ nodes: [img('n'), img('other')] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    if (phase === 'saving') io.save.mockImplementationOnce(async () => {
      await gate;
      return { mediaUrl: 'asset://localhost/a.png', sourceUrl: png('a'), filePath: 'a.png' };
    });
    else io.request.mockImplementationOnce(async () => { await gate; return Response.json({ data: [{ url: png('a') }] }); });
    const first = executeGeneration('n');
    try {
      if (phase !== 'preparing') await vi.waitFor(() => expect(phase === 'saving' ? io.save : io.request).toHaveBeenCalledOnce());
      expect(await executeGeneration('n')).toMatchObject({ success: false, message: expect.stringContaining('已有活动调用') });
      expect(await executeGeneration('other')).toMatchObject({ success: true });
    } finally { release(); }
    expect(await first).toMatchObject({ success: true });
    expect(io.request).toHaveBeenCalledTimes(2);
    expect(io.save).toHaveBeenCalledTimes(2);
    expect(pending()).toEqual([]);
  });
});

describe('未知提交与原结果恢复', () => {
  it.each(['断网', '成功但无图片', '非合同任务号', '网关超时'])('标准图片%s后禁止再次生成', async (kind) => {
    if (kind === '断网') io.request.mockRejectedValueOnce(new Error('network offline'));
    else if (kind === '网关超时') io.request.mockResolvedValueOnce(new Response('', { status: 504 }));
    else io.request.mockResolvedValueOnce(Response.json({ data: kind === '非合同任务号' ? [{ task_id: 'unknown' }] : [] }));
    expect(await executeGeneration('n')).toMatchObject({ success: false, recovery: { state: 'unknown' } });
    const original = pending()[0];
    expect(original).toMatchObject({ taskId: '', submitted: false, mediaRecoveryState: 'submit_unknown' });
    expect(await executeGeneration('n')).toMatchObject({ success: false });
    await expect(resumeMediaNodeTask('n', undefined, original)).rejects.toThrow('未知');
    expect(io.request).toHaveBeenCalledOnce();
    expect(pending()[0].attemptId).toBe(original.attemptId);
  });
  it('确认拒绝则收回占位，可修正参数再提交', async () => {
    io.request.mockResolvedValueOnce(Response.json({ error: { message: 'invalid parameter' } }, { status: 400 }));
    expect((await executeGeneration('n')).success).toBe(false);
    expect(pending()).toHaveLength(0);
    expect((await executeGeneration('n')).success).toBe(true);
    expect(io.request).toHaveBeenCalledTimes(2);
  });
  it.each(['image', 'video', 'audio'] as const)('自定义同步 %s 提交前拒绝不占位，丢失回包必须保留占位', async (category) => {
    const args = { category, nodeId: 'n', variables: { prompt: '测试' },
      model: { id: 'model', name: '测试', category, providerConfigId: 'compat', modelId: 'test-image',
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/generations', body: { prompt: '{{prompt}}' } },
          response: { type: 'json', result: { urlPath: 'url' } } } } } } as const;
    useAppStore.getState().updateNodeDataTransient('n', { type: `ai-${category}` });
    await expect(runConfiguredModelProtocol({ ...args, beforeSubmit: () => { throw new Error('过期'); } })).rejects.toThrow('过期');
    expect(io.request).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(0);
    io.request.mockRejectedValueOnce(new Error('response lost'));
    await expect(runConfiguredModelProtocol(args)).rejects.toMatchObject({ reason: 'submit_unknown' });
    expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
    expect(io.request).toHaveBeenCalledOnce();
  });
  it.each(['gpt-4o-mini-tts', 'flowmusic', 'suno'])('APIMart %s 拒绝过期提交，丢失回包不可重投', async (model) => {
    useAppStore.getState().updateNodeDataTransient('n', { type: 'ai-audio', provider: 'apimart', model: 'apimart/' + model });
    const request = { model: 'apimart/' + model, provider: 'apimart', prompt: '测试声音', nodeId: 'n', musicDuration: 60 };
    await expect(generateAudio(request, undefined, () => { throw new Error('过期'); })).rejects.toThrow('过期');
    expect(io.request).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(0);
    io.request.mockRejectedValueOnce(new Error('response lost'));
    await expect(generateAudio(request)).rejects.toMatchObject({ reason: 'submit_unknown' });
    expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
    expect(io.request).toHaveBeenCalledOnce();
  });
  it.each(['丢失音乐响应', '移除回执', '第二次校验拒绝', '完成'])('Flow Music 两阶段 %s，不重发歌词或音乐', async (phase) => {
    useAppStore.getState().updateNodeDataTransient('n', { type: 'ai-audio', provider: 'apimart', model: 'apimart/flowmusic' });
    const args = { provider: 'apimart', model: 'apimart/flowmusic', nodeId: 'n', prompt: '风', autoGenerateLyrics: true };
    const posts = () => io.request.mock.calls.filter(([, init]) => init?.method === 'POST');
    io.request.mockResolvedValueOnce(Response.json({ data: { taskId: 'lyrics-1' } }))
      .mockImplementationOnce(async () => {
        if (phase === '移除回执') {
          expect(discardMediaTask(pending()[0])).toBe(false);
          // 正常操作不能释放在途提交。模拟项目被移除导致账本记录在回包时已不存在。
          localStorage.removeItem('ai_canvas_pending_tasks');
        }
        return Response.json({ data: { task_id: 'lyrics-1', status: 'completed', result: {
          lyrics: [{ title: '山', lyrics: '风吹过' }],
        } } });
      })
      .mockImplementationOnce(async () => {
        expect(pending()[0]).toMatchObject({ audioTaskStage: 'music', taskId: '', mediaSubmissionUncertain: true });
        if (phase === '丢失音乐响应') throw new Error('lost');
        return Response.json({ task_id: 'music-1' });
      }).mockResolvedValueOnce(Response.json({ data: { status: 'completed', task_id: 'music-1',
        result: { music: [{ audio_url: baseUrl + '/ok.mp3' }] } } }));
    let checks = 0;
    const result = generateAudio(args, undefined, () => {
      if (++checks === 2 && phase === '第二次校验拒绝') throw new Error('stale');
    });
    if (phase === '完成') {
      await expect(result).resolves.toMatchObject({ taskReceipt: { taskId: 'music-1' } });
      expect(pending()[0]).toMatchObject({ audioTaskStage: 'music', mediaSubmissionUncertain: false });
    } else {
      await expect(result).rejects.toThrow();
      if (phase === '移除回执') expect(pending()).toEqual([]);
      if (phase === '第二次校验拒绝') expect(pending()[0]).toMatchObject({ taskId: 'lyrics-1', audioTaskStage: 'lyrics' });
      if (phase === '丢失音乐响应') {
        expect(pending()[0]).toMatchObject({ taskId: '', audioTaskStage: 'music', mediaRecoveryState: 'submit_unknown' });
        expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
      }
    }
    expect(posts()).toHaveLength(['完成', '丢失音乐响应'].includes(phase) ? 2 : 1);
  });

  it.each(['断网', '落盘失败'])('方舟图片%s，计费和媒体交付分开记录', async (kind) => {
    useAppStore.getState().updateNodeDataTransient('n', { provider: 'volcengine',
      model: 'volcengine/doubao-seedream-5-0-pro-260628', imageSize: '2K', aspectRatio: '1:1' });
    if (kind === '断网') io.request.mockRejectedValueOnce(new Error('response lost'));
    else io.save.mockRejectedValueOnce(new Error('disk offline'));
    expect((await executeGeneration('n')).success).toBe(false);
    expect(io.bill.mock.calls.at(-1)?.[1].status).toBe(kind === '断网' ? 'unknown' : 'succeeded');
    if (kind === '断网') expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
    else await resumeMediaNodeTask('n', undefined, pending()[0]);
    expect(pending().length).toBe(kind === '断网' ? 1 : 0);
    expect(io.request).toHaveBeenCalledOnce();
  });
  it('暂存只剩半批旧快照时不误交付、不查询虚构任务、不能直接重投', async () => {
    io.request.mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'aW1hZ2VwYXlsb2Fk' }] }));
    io.save.mockRejectedValueOnce(new Error('disk offline'));
    expect((await executeGeneration('n')).success).toBe(false);
    const original = pending()[0];
    expect(original).toMatchObject({ stagedMediaResults: true, stagedMediaCount: 1 });
    savePendingTask({ ...original, stagedMediaCount: 2 });
    await expect(resumeMediaNodeTask('n', undefined, original)).rejects.toThrow('原暂存媒体不可用');
    expect(pending()[0]).toMatchObject({ mediaRecoveryState: 'submit_unknown' });
    expect(pending()[0].stagedMediaResults).toBeUndefined();
    expect(() => prepareMediaNodeGeneration('n', original)).toThrow('未知');
    expect(io.save).toHaveBeenCalledOnce();
    expect(io.request).toHaveBeenCalledOnce();
  });

  it('已确认的重新生成只对原来的回执生效，准备中的新任务即使有本地 ID 也不能覆盖它', () => {
    const prior = savePendingTask({ projectId, nodeId: 'n', nodeType: 'ai-image', taskType: 'custom-protocol',
      provider: 'general', taskId: 'id', submitted: true, mediaRecoveryState: 'query_paused' });
    expect(() => prepareMediaNodeGeneration('n')).toThrow('未交付');
    expect(() => prepareMediaNodeGeneration('n', { ...prior, attemptId: 'stale' })).toThrow('已变化');
    expect(() => savePendingTask({ projectId, nodeId: 'n', nodeType: 'ai-image', taskType: 'muse',
      provider: 'muse', taskId: crypto.randomUUID(), submitted: false })).toThrow('未重新提交');
    expect(pending()[0]).toMatchObject(prior);
    prepareMediaNodeGeneration('n', prior);
    expect(pending()).toHaveLength(1);
    expect(pending()[0]).toMatchObject({ taskId: prior.taskId, attemptId: prior.attemptId });
    expect(pending()[0].nodeId).not.toBe('n');
    expect(io.request).not.toHaveBeenCalled();
  });

  it('Base64 图片落盘失败，任务无正文，两次同时恢复只保存一次', async () => {
    io.request.mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'aW1hZ2VwYXlsb2Fk' }] }));
    io.save.mockRejectedValueOnce(new Error('disk offline'));
    io.save.mockResolvedValue({ mediaUrl: 'asset://localhost/result.png', filePath: 'result.png' });
    expect((await executeGeneration('n')).success).toBe(false);
    expect(pending()[0]).toMatchObject({ mediaRecoveryState: 'delivery_pending', stagedMediaResults: true });
    expect(localStorage.getItem('ai_canvas_pending_tasks')).not.toContain('aW1hZ2VwYXlsb2Fk');
    const original = pending()[0];
    const outcomes = await Promise.allSettled([resumeMediaNodeTask('n', undefined, original), resumeMediaNodeTask('n', undefined, original)]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
    expect(io.save).toHaveBeenCalledTimes(2);
    expect(io.save.mock.calls[1][0]).toMatch(/^data:image\/.*aW1hZ2VwYXlsb2Fk$/);
    expect(io.request).toHaveBeenCalledOnce();
    expect(pending()).toEqual([]);
  });
  it('历史失败只重写历史，不重新下载、提交或覆盖已经保存的节点', async () => {
    const history = vi.fn().mockRejectedValueOnce(new Error('history unavailable')).mockResolvedValue(undefined);
    useAppStore.setState({ recordOutputHistory: history });
    await expect(executeGeneration('n')).resolves.toMatchObject({ success: false });
    const task = pending()[0];
    expect(task).toMatchObject({ mediaHistoryPending: true, deliveredNodeStamp: expect.any(String) });
    expect(useAppStore.getState().nodes[0].data.filePath).toBe('a.png');
    expect((await executeGeneration('n')).success).toBe(false);
    await resumeMediaNodeTask('n', undefined, task);
    expect(history).toHaveBeenCalledTimes(2);
    expect(history.mock.calls[1][3]).toEqual(history.mock.calls[0][3]);
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save).toHaveBeenCalledOnce();
    expect(pending()).toEqual([]);
  });

  it.each(['提交', '保存'])('%s期间原尝试失效，迟到的结果不能回填或确认新任务', async (stage) => {
    const replace = () => savePendingTask({ nodeId: 'n', projectId, nodeType: 'ai-image', provider: 'general',
      taskType: 'custom-protocol', taskId: 'newer', submitted: true, attemptId: 'other-attempt', providerConfigId: 'compat' });
    if (stage === '提交') io.request.mockImplementationOnce(async () => { replace(); return Response.json({ data: [{ url: png('old') }] }); });
    else io.save.mockImplementationOnce(async () => { replace(); return { mediaUrl: png('old'), sourceUrl: png('old') }; });
    expect((await executeGeneration('n')).success).toBe(false);
    expect(pending()).toMatchObject([{ taskId: 'newer', attemptId: 'other-attempt' }]);
    expect(useAppStore.getState().nodes[0].data.imageUrl).toBeUndefined();
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save).toHaveBeenCalledTimes(stage === '提交' ? 0 : 1);
  });

  it('保存失败后换图，精确恢复也不能覆盖已有产物', async () => {
    io.save.mockRejectedValueOnce(new Error('disk offline'));
    expect((await executeGeneration('n')).success).toBe(false);
    const original = pending()[0];
    useAppStore.getState().updateNodeDataTransient('n', { imageUrl: png('other'), artifactId: 'other', status: 'success' });
    await expect(resumeMediaNodeTask('n', undefined, original)).rejects.toThrow('占用');
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ imageUrl: png('other'), status: 'success', artifactId: 'other' });
    expect(io.save).toHaveBeenCalledOnce();
    expect(pending()).toHaveLength(1);
    discardMediaTask(original);
  });
});

describe('批量子任务隔离', () => {
  const apimartBatch = (count: number) => generateApimartImagesBatch('test-key', baseUrl, 'gpt-image-2', '猫', '2K', '1:1',
    { width: 1024, height: 1024 }, [], count, 'n');
  const query = (url: string) => {
    const id = new URL(url).pathname.split('/').at(-1)!;
    return Response.json({ data: { status: 'completed', task_id: id, result: { images: [{ url: png(id) }] } } });
  };

  it('第 2 个任务先返回时仍保留在途状态，全部确认才按原顺序交付', async () => {
    let first!: (response: Response) => void;
    io.request.mockImplementationOnce(() => new Promise<Response>((resolve) => { first = resolve; }))
      .mockResolvedValueOnce(Response.json({ task_id: 'B' })).mockImplementation(async (url: string) => query(url));
    const batch = apimartBatch(2);
    try {
      await vi.waitFor(() => expect(pending()[0]).toMatchObject({ taskIds: ['B'], mediaSubmissionUncertain: true }));
      expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
    } finally { first(Response.json({ data: [{ task_id: 'A' }], task_id: 'A' })); }
    expect((await batch).results.map((item) => item.url)).toEqual([png('A'), png('B')]);
    expect(pending()[0]).toMatchObject({ taskIds: ['A', 'B'], mediaSubmissionUncertain: false });
    expect(io.request).toHaveBeenCalledTimes(4);
  });

  it('并发 3 个请求中有一个丢回包，停止启动第 4 个，继续查询只写入两个已知结果', async () => {
    useAppStore.setState({ nodes: [img('n', 4)] });
    let submitted = 0;
    io.request.mockImplementation(async (url: string, init: RequestInit) => {
      if (init.method !== 'POST') return query(url);
      submitted++;
      if (submitted === 1) throw new Error('lost');
      return Response.json({ task_id: 'T' + submitted });
    });
    await expect(apimartBatch(4)).rejects.toMatchObject({ reason: 'submit_unknown' });
    expect(submitted).toBe(3);
    expect(pending()[0]).toMatchObject({ taskIds: ['T2', 'T3'], mediaSubmissionUncertain: true });
    await resumeMediaNodeTask('n');
    expect(io.save.mock.calls.map(([url]) => url)).toEqual([png('T2'), png('T3')]);
    expect(pending()[0].imageTaskIndexes).toEqual([1, 2]);
    expect(useAppStore.getState().nodes.map((node) => node.data.filePath)).toEqual([undefined, 'T2.png', 'T3.png', undefined]);
    expect(pending()[0]).toMatchObject({ mediaRecoveryState: 'submit_unknown', mediaSubmissionUncertain: true });
    expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
    await resumeMediaNodeTask('n');
    expect(submitted).toBe(3);
    expect(io.save).toHaveBeenCalledTimes(2);
  });

  it('不同付费提交复用同一个任务号时，只能取回一次并保留待核对状态', async () => {
    useAppStore.setState({ nodes: [img('n', 4)] });
    let posts = 0;
    io.request.mockImplementation(async (url: string, init: RequestInit) => {
      if (init.method !== 'POST') return query(url);
      posts++;
      return Response.json({ data: { task_id: 'same' } });
    });
    await expect(apimartBatch(4)).rejects.toMatchObject({ reason: 'submit_unknown' });
    expect(posts).toBe(3);
    expect(pending()[0]).toMatchObject({ taskIds: ['same'], mediaSubmissionUncertain: true });
    await resumeMediaNodeTask('n');
    expect(io.save.mock.calls.map(([url]) => url)).toEqual([png('same')]);
    expect(posts).toBe(3);
    expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
  });

  const cccBatch = (count: number) => generateImageStandardBatch({
    apiKey: 'test-key', baseUrl, modelName: 'gpt-image-2', prompt: '猫', nodeId: 'n',
    dimensions: { width: 1024, height: 1024 }, providerConfigId: 'compat', asyncTaskProvider: 'cccapi',
  }, count);

  it.each(['completed', 'failed'])('CCC 回包错号，即使为 %s 也不确认原任务，恢复仍只查原任务', async (status) => {
    io.request.mockResolvedValueOnce(Response.json({ data: { taskId: 'original' } }))
      .mockImplementation(async () => Response.json({ data: { task_id: 'foreign', status,
        result: { images: [{ url: png('foreign') }] } } }));
    await expect(cccBatch(1)).rejects.toMatchObject({ name: 'MediaTaskPausedError' });
    await resumeMediaNodeTask('n');
    expect(io.save).not.toHaveBeenCalled();
    expect(pending()[0]).toMatchObject({ taskId: 'original', mediaRecoveryState: 'query_paused' });
    io.request.mockImplementation(async (url: string) => query(url));
    await resumeMediaNodeTask('n');
    expect(io.save.mock.calls.map(([url]) => url)).toEqual([png('original')]);
    expect(pending()).toEqual([]);
    expect(io.request.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  });

  it.each(['APIMart', 'CCC'])('%s 第二个任务明确失败时，第三张仍写入第三格，恢复不补单', async (provider) => {
    useAppStore.setState({ nodes: [img('n', 3)] });
    let posts = 0;
    const ids = ['A', 'B', 'C'];
    io.request.mockImplementation(async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        const id = ids[posts++];
        return Response.json(provider === 'CCC' ? { data: ids.map((taskId) => ({ taskId })) } : { task_id: id });
      }
      return new URL(url).pathname.endsWith('/B') ? Response.json({ data: { task_id: 'B', status: 'failed' } }) : query(url);
    });
    const batch = await (provider === 'CCC' ? cccBatch(3) : apimartBatch(3));
    expect(batch).toMatchObject({ outputIndexes: [0, 2], failedCount: 1, allTasksSettled: true });
    expect(pending()[0]).toMatchObject({ taskIds: ['A', 'C'], imageTaskIndexes: [0, 2] });
    await resumeMediaNodeTask('n');
    expect(useAppStore.getState().nodes.map((node) => node.data.filePath)).toEqual(['A.png', undefined, 'C.png']);
    expect(posts).toBe(provider === 'CCC' ? 1 : 3);
    expect(pending()).toEqual([]);
  });

  it('同批生成时不允许从子节点重复调用', async () => {
    useAppStore.setState({ nodes: [img('n', 3)] });
    let finish!: (result: Response) => void;
    io.request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const batch = executeGeneration('n');
    await vi.waitFor(() => expect(io.request).toHaveBeenCalledOnce());
    const child = useAppStore.getState().nodes.find((node) => node.id !== 'n')!;
    try { expect((await executeGeneration(child.id)).success).toBe(false); }
    finally { finish(Response.json({ data: ['a', 'b', 'c'].map((id) => ({ url: png(id) })) })); }
    expect((await batch).success).toBe(true);
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save).toHaveBeenCalledTimes(3);
  });

  it('未知批次阻止从任意子节点重新发单，核对后手动解除整批状态', async () => {
    useAppStore.setState({ nodes: [img('n', 3)] });
    io.request.mockRejectedValueOnce(new Error('lost'));
    expect((await executeGeneration('n')).success).toBe(false);
    const task = pending()[0];
    expect(task.imageBatchSlots).toHaveLength(3);
    for (const { nodeId } of task.imageBatchSlots!) {
      expect((await executeGeneration(nodeId)).success).toBe(false);
    }
    expect(io.request).toHaveBeenCalledOnce();
    expect(pending()[0].attemptId).toBe(task.attemptId);
    discardMediaTask(task);
    expect(useAppStore.getState().nodes.some((node) => node.data.mediaTaskState)).toBe(false);
    expect(() => prepareMediaNodeGeneration(task.imageBatchSlots![1].nodeId)).not.toThrow();
  });

  it.each(['reorder', 'replace', 'delete'])('部分保存后 %s 只补存原批次的缺口，保留用户换图', async (change) => {
    useAppStore.setState({ nodes: [img('n', 3)] });
    io.request.mockResolvedValueOnce(Response.json({ data: ['a', 'b', 'c'].map((id) => ({ url: png(id) })) }));
    const persist = io.save.getMockImplementation()!;
    let fail = true;
    io.save.mockImplementation(async (url: string) => {
      if (fail && url === png('b')) throw new Error('disk full');
      return persist(url);
    });
    expect((await executeGeneration('n')).success).toBe(false);
    const task = pending()[0];
    const [first, second, third] = task.imageBatchSlots!.map((slot) => slot.nodeId);
    expect((await executeGeneration(second)).success).toBe(false);
    if (change === 'replace') useAppStore.getState().updateNodeDataTransient(second, { imageUrl: png('user'), status: 'success' });
    useAppStore.setState((s) => ({ nodes: s.nodes.filter((n) => change !== 'delete' || n.id !== second).reverse() }));
    fail = false;
    await resumeMediaNodeTask('n');
    const nodes = useAppStore.getState().nodes;
    const data = (id: string) => nodes.find((node) => node.id === id)?.data;
    expect(data(first)?.sourceUrl).toBe(png('a'));
    expect(data(third)?.sourceUrl).toBe(png('c'));
    if (change === 'replace') expect(data(second)?.imageUrl).toBe(png('user'));
    if (change === 'reorder') expect(data(second)?.sourceUrl).toBe(png('b'));
    expect(nodes.filter((n) => n.data.sourceUrl === png('b'))).toHaveLength(1);
    expect(pending()).toHaveLength(0);
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save.mock.calls.map(([url]) => url)).toEqual([png('a'), png('b'), png('c'), png('b')]);
  });

  it.each([1, 3])('保存前的手工换图优先于迟到结果，数量 %s', async (count) => {
    useAppStore.setState({ nodes: [img('n', count)] });
    io.request.mockImplementationOnce(async () => {
      useAppStore.getState().updateNodeDataTransient('n', { imageUrl: png('user'), status: 'success' });
      return Response.json({ data: [{ url: png('a') }] });
    });
    expect((await executeGeneration('n')).success).toBe(false);
    expect(useAppStore.getState().nodes.find((node) => node.id === 'n')?.data.imageUrl).toBe(png('user'));
    await expect(resumeMediaNodeTask('n')).rejects.toThrow('占用');
    expect(io.request).toHaveBeenCalledOnce();
  });

  it('方舟第 2 个子请求失联，首张可以保存，后续不再提交', async () => {
    useAppStore.getState().updateNodeDataTransient('n', { provider: 'volcengine', batchCount: 4,
      model: 'volcengine/doubao-seedream-5-0-pro-260628', imageSize: '2K', aspectRatio: '1:1' });
    io.request.mockResolvedValueOnce(Response.json({ data: [{ url: png('one') }] })).mockRejectedValueOnce(new Error('lost'));
    expect((await executeGeneration('n')).success).toBe(false);
    expect(io.request).toHaveBeenCalledTimes(2);
    expect(pending()[0]).toMatchObject({ mediaSubmissionUncertain: true, resultUrls: [png('one')] });
    await resumeMediaNodeTask('n');
    expect(io.save).toHaveBeenCalledOnce();
    expect(() => prepareMediaNodeGeneration('n')).toThrow('未知');
    expect(io.request).toHaveBeenCalledTimes(2);
  });
});

describe('分镜补图通过节点统一提交与交付', () => {
  const frame = { projectId, nodeId: 'sheet', rowIds: ['r1'], modelRef: 'general/model' };
  const current = () => useAppStore.getState();
  beforeEach(() => {
    useAppStore.setState({ nodes: [{ id: 'sheet', type: 'ai-shotlist', position: { x: 400, y: 0 },
      data: { type: 'ai-shotlist', label: '表', shotlistRows: [
        { id: 'r1', shotNo: '01', content: '清晨的车站', frame: null },
        { id: 'r2', shotNo: '02', content: '到站', frame: null },
      ] } }] });
  });

  it.each(['marker', 'legacy'])('保存失败只取原图，带鉴权及取消信号，成功清账 %s', async (version) => {
    io.save.mockRejectedValueOnce(new Error('disk full'));
    const [failed] = await generateShotlistFrames(frame);
    expect(failed.status).toBe('error');
    expect(pending()).toHaveLength(1);
    if (version === 'legacy') current().updateNodeDataTransient(failed.nodeId!, { shotlistFrameTarget: undefined });
    const [saved] = await generateShotlistFrames(frame);
    expect(saved).toEqual({ ...failed, status: 'success' });
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save).toHaveBeenCalledTimes(2);
    for (const call of io.save.mock.calls) expect(call[4]).toMatchObject({
      signal: expect.any(AbortSignal), mediaDownloadAccess: { providerConfigId: 'compat', origin: 'https://mock.example' },
    });
    expect(pending()).toEqual([]);
    expect(current().nodes).toHaveLength(2);
    expect(current().nodes[0].data.shotlistRows?.[0].frame?.nodeId).toBe(failed.nodeId);
  });

  it('丢回包后即使修改分镜提示词也不会重复提交，其他镜头仍可独立生成', async () => {
    io.request.mockRejectedValueOnce(new Error('lost'));
    const [first] = await generateShotlistFrames(frame);
    const again = await generateShotlistFrames({ ...frame, rowIds: ['r1', 'r2'], prompts: { r1: '改了' } });
    expect(again[0]).toEqual({ ...first, status: 'error' });
    expect(again[1].status).toBe('success');
    expect(current().nodes).toHaveLength(3);
    expect(io.request).toHaveBeenCalledTimes(2);
    expect(pending()).toMatchObject([{ nodeId: first.nodeId, mediaRecoveryState: 'submit_unknown' }]);
  });

  it('取消正在保存的补图，后续从原回执恢复，不重新提交', async () => {
    const controller = new AbortController();
    io.save.mockImplementationOnce(async (_url, _id, _type, _label, { signal }) => {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const attempt = generateShotlistFrames({ ...frame, signal: controller.signal });
    await vi.waitFor(() => expect(io.save).toHaveBeenCalledOnce());
    controller.abort();
    const [cancelled] = await attempt;
    expect(cancelled.status).toBe('cancelled');
    expect(io.save.mock.calls[0][4].signal.aborted).toBe(true);
    await vi.waitFor(() => expect(pending()[0].mediaRecoveryState).toBe('delivery_pending'));
    const [saved] = await generateShotlistFrames(frame);
    expect(saved).toEqual({ ...cancelled, status: 'success' });
    expect(io.request).toHaveBeenCalledOnce();
  });

  it.each([false, true])('新项目两镜均经过实际原生提交守卫，接受各自的单次交付修订（旧队列损坏 %s）', async (broken) => {
    if (broken) localStorage.setItem('ai_canvas_pending_tasks', '{invalid-json');
    const gen = vi.spyOn(await import('../../src/services/generationService'), 'executeGeneration');
    const adapter = await import('../../src/services/ai/nativeMedia/nativeBuiltinImageTask');
    const { isNativeVideoSubmissionGuard } = await import('../../src/services/ai/nativeMedia/nativeVideoSubmission');
    const { nativeMediaOutputArtifactId } = await import('../../src/services/ai/nativeMedia/nativeMediaCollectionCanvas');
    const normalize = vi.fn(async () => ({ targetPatch: {}, nodePatches: new Map() }));
    useAppStore.setState({ normalizeNativeMediaGenerationInputs: normalize,
      projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'test',
      projectId, projectEpoch: 0, canvasId: projectId, episodeId: null, canvasEpoch: 0, canvasRevision: current().getCurrentRevision() } });
    const submit = vi.spyOn(adapter, 'runNativeBuiltinImageTask').mockImplementation(async (input) => {
      expect(isNativeVideoSubmissionGuard(input.beforeSubmit)).toBe(true);
      await input.execute(async () => { await input.beforeSubmit?.(); }, async () => undefined);
      const op = crypto.randomUUID();
      current().updateNodeDataTransient(input.nodeId!, {
        status: 'success', imageUrl: 'asset://localhost/' + op, artifactId: nativeMediaOutputArtifactId(op, 0),
      });
      current().incrementRevision();
      throw Object.assign(new Error('delivered'), { name: 'NativeMediaTaskDelivered', nativeOperationId: op });
    });
    const result = await generateShotlistFrames({ ...frame, rowIds: ['r1', 'r2'] });
    expect(await Promise.all(gen.mock.results.map((item) => item.value))).toEqual([{ success: true }, { success: true }]);
    expect(result.map((item) => item.status)).toEqual(['success', 'success']);
    expect(normalize).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(io.request).toHaveBeenCalledTimes(2);
    expect(io.save).not.toHaveBeenCalled();
    if (broken) expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe('{invalid-json');
    else expect(pending()).toEqual([]);
  });
});

describe('插件模型只交付到原宿主会话', () => {
  function setup(category: 'image' | 'video' | 'audio' = 'image', native = false) {
    const state = useAppStore.getState();
    const model = { ...state.config.generalModels![0], category, modelId: 'fixture-' + category,
      executionProfile: { preset: 'custom' as const, protocol: { version: 2 as const, mode: 'sync' as const,
        submit: { method: 'POST' as const, path: '/generations', body: { prompt: '{{prompt}}' } },
        response: { type: 'json' as const, result: { urlPath: 'url' } } } } };
    const item = { id: 'general/model', category, provider: 'general', name: 'Mock' };
    useAppStore.setState({ installedPlugins: [plugin], config: { ...state.config, generalModels: [model] },
      ...(native ? { projectExecutionContext: { kind: 'canvas' as const, schemaVersion: 2 as const, modelGeneration: 1 as const,
        runtimeEpoch: 'test', projectId, projectEpoch: 0, canvasId: projectId, episodeId: null, canvasEpoch: 0, canvasRevision: 0 } } : {}) });
    const current = useAppStore.getState();
    const permissions = ['models.read', 'models.invoke'] as const;
    const trustedMediaReferences = new Set<string>();
    const url = baseUrl + '/protected.' + ({ image: 'png', video: 'mp4', audio: 'wav' } as const)[category];
    io.request.mockImplementation(async () => Response.json({ url }));
    const signal = new AbortController().signal;
    const context = { pluginId: plugin.id, projectId, nodeId: 'n', permissions: [...permissions], signal,
      title: '测试', trustedMediaReferences, models: [item], toolId: 'rewrite',
      effect: { type: 'model.generate', modelId: item.id, prompt: '不应出现在任务中的提示词' },
      resourceReadContext: { pluginId: plugin.id, sourceDigest: plugin.sourceDigest!, revisionDigest: plugin.revisionDigest!,
        invocationId: 'invocation', projectId, nodeId: 'n', baseRevision: current.getCurrentRevision(), permissions, state: current,
        expectedContext: captureLegacyCanvasContext(current)! } };
    return { context, run: () => executePluginUiHostEffect(context), url, signal, trustedMediaReferences };
  }

  it.each(['image', 'video', 'audio'] as const)('%s 提交和落盘各一次，插件仅获得本轮引用', async (kind) => {
    const { run, trustedMediaReferences, url, signal } = setup(kind);
    const result = await run();
    expect(result).toEqual({ type: 'model.generate', ok: true, value: {
      url: expect.stringContaining('plugin-result/'), ...(kind === 'audio' ? { title: null, lyrics: null } : {}),
    } });
    const ref = (result.value as { url: string }).url;
    expect(trustedMediaReferences.has(ref)).toBe(true);
    expect(pluginMediaUrl(trustedMediaReferences, ref)).toBe(url.replace('https://mock.example', 'asset://localhost'));
    expect(() => pluginMediaUrl(new Set(), ref)).toThrow('已失效');
    expect(JSON.stringify(result)).not.toMatch(/test-key|protected|taskReceipt|filePath|headers/);
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save).toHaveBeenCalledExactlyOnceWith(url, projectId, 'ai-' + kind, expect.any(String),
      expect.objectContaining({ signal, mediaDownloadAccess: expect.objectContaining({ providerConfigId: 'compat' }) }));
    expect(useAppStore.getState().nodes[0].data.imageUrl).toBeUndefined();
    expect(pending()).toEqual([]);
  });

  it.each(['image', 'video', 'audio'] as const)('缺少可信新项目交付目标的 %s 在请求前拒绝', async (kind) => {
    const { run } = setup(kind, true);
    expect((await run()).error).toContain('交付目标');
    expect(io.request).not.toHaveBeenCalled();
    expect(io.save).not.toHaveBeenCalled();
  });

  it('向插件交付前落盘失败，按原参数只继续保存，不能由普通节点恢复', async () => {
    const { context, run, trustedMediaReferences } = setup();
    io.save.mockRejectedValueOnce(new Error('/Users/private/disk full'));
    const failed = await run();
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain('/Users');
    const [task] = pending();
    expect(task.mediaContext?.pluginDelivery?.anchorNodeId).toBe('n');
    expect(JSON.stringify(task)).not.toMatch(/test-key|不应出现在任务中|private/);
    expect(trustedMediaReferences.size).toBe(0);
    await expect(resumeMediaNodeTask(task.nodeId, undefined, task)).rejects.toThrow();
    expect((await executePluginUiHostEffect({ ...context, effect: { ...context.effect, prompt: '替换' } })).ok).toBe(false);
    expect((await run()).ok).toBe(true);
    expect(io.request).toHaveBeenCalledOnce();
    expect(io.save).toHaveBeenCalledTimes(2);
    expect(pending()).toEqual([]);
  });

  it('接口断线后重复同一插件操作也不再提交', async () => {
    const { run } = setup();
    io.request.mockRejectedValueOnce(new Error('lost'));
    expect((await run()).ok).toBe(false);
    expect((await run()).ok).toBe(false);
    expect(io.request).toHaveBeenCalledOnce();
    expect(pending()[0].mediaRecoveryState).toBe('submit_unknown');
  });

  it('插件恢复提示只在原项目原节点的原工具中显示，保存中不允许手动清除', async () => {
    const { run } = setup();
    const view = (toolId = 'rewrite', pluginId = plugin.id, nodeId = 'n') => renderToStaticMarkup(
      createElement(PluginMediaRecovery, { projectId: useAppStore.getState().currentProjectId, nodeId, toolId, pluginId, busy: false }));
    let inFlight: unknown;
    io.save.mockImplementationOnce(async () => {
      try { discardMediaTask(pending()[0]); } catch (error) { inFlight = error; }
      throw new Error('disk offline');
    });
    expect((await run()).ok).toBe(false);
    expect(inFlight).toMatchObject({ message: '原插件任务仍在处理' });
    expect(view()).toContain('请用原插件和相同设置继续取回结果');
    expect(view('other')).toBe('');
    expect(view('rewrite', 'other')).toBe('');
    expect(view('rewrite', plugin.id, 'other')).toBe('');
    useAppStore.setState({ currentProjectId: 'other' });
    expect(view()).toBe('');
    useAppStore.setState({ currentProjectId: projectId });
    discardMediaTask(pending()[0]);
    expect(view()).toBe('');
    expect(io.request).toHaveBeenCalledOnce();
  });

  it('插件 Suno 原任务查询失联后，重跑原工具仅恢复音轨并确认原回执', async () => {
    const { context } = setup('audio');
    const model = { id: 'apimart/suno', provider: 'apimart', name: 'Suno', category: 'audio' as const };
    const run = () => executePluginUiHostEffect({ ...context, models: [model], effect: { ...context.effect, modelId: model.id } });
    io.request.mockResolvedValueOnce(Response.json({ data: [{ task_id: 'suno-1' }] }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ data: { task_id: 'suno-1', status: 'completed', result: {
        music: [{ audio_url: baseUrl + '/suno-1.mp3' }],
      } } }));
    expect((await run()).ok).toBe(false);
    expect(pending()[0]).toMatchObject({ taskType: 'apimart-flow-music', taskId: 'suno-1' });
    expect((await run()).ok).toBe(true);
    expect(pending()).toEqual([]);
    expect(io.request.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
    expect(io.save).toHaveBeenCalledOnce();
  });

  it('下载期间切换插件修订，不向旧插件交付或清账', async () => {
    const { run, trustedMediaReferences } = setup();
    io.save.mockImplementationOnce(async () => {
      useAppStore.setState({ installedPlugins: [{ ...plugin, revisionDigest: 'c'.repeat(64) }] });
      return { mediaUrl: 'asset://localhost/img.png', filePath: 'img.png' };
    });
    expect((await run()).ok).toBe(false);
    expect(trustedMediaReferences.size).toBe(0);
    expect(pending()).toHaveLength(1);
    expect(io.request).toHaveBeenCalledOnce();
  });
});

describe('旧项目 RunningHub 图片回执', () => {
  function restoreOldBatch() {
    localStorage.setItem('ai_canvas_pending_tasks', JSON.stringify([{
      projectId, nodeId: 'n', nodeType: 'ai-image', taskType: 'runninghub', provider: 'runninghub-model',
      providerConfigId: 'compat', taskId: 'a', taskIds: ['a', 'b'], submitted: true,
    }]));
    useAppStore.setState({ nodes: [img('n', 2)] });
  }
  function reply(taskId: string) {
    return Response.json({ code: 0, data: { taskId, status: 'SUCCESS', results: [{ url: png(taskId) }] } });
  }
  function checkQueries() {
    expect(io.request.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual(
      ['a', 'b', 'a', 'b'].map((taskId) => [baseUrl + '/query', { taskId }]),
    );
  }
  it('批量执行跳过待交付源、子节点和下游，不动旧回执，独立节点只提交一次', async () => {
    restoreOldBatch();
    io.request.mockImplementation(async (_, init) => reply(JSON.parse(init.body).taskId));
    io.save.mockRejectedValueOnce(new Error('disk full'));
    await resumeMediaNodeTask('n');
    const before = pending();
    const ids = before[0].imageBatchSlots!.map((slot) => slot.nodeId);
    const edges = [{ id: 'link', source: ids[1], target: 'child' }];
    useAppStore.setState((state) => ({ nodes: [...state.nodes, img('child'), img('free')], edges }));
    io.request.mockReset().mockResolvedValue(Response.json({ data: [{ url: png('free') }] }));
    const store = useAppStore.getState();
    await expect(batchExecuteNodes([...ids, 'child', 'free', 'free'], store.nodes, edges, store))
      .resolves.toEqual({ ok: 1, fail: 0, skipped: 3 });
    expect(io.request).toHaveBeenCalledOnce();
    expect(pending()).toEqual(before);
    expect(useAppStore.getState().nodes.find((node) => node.id === 'free')?.data.filePath).toEqual('free.png');
  });
  it('单张落盘失败仍保留原批次，再取回只保存缺少的图', async () => {
    restoreOldBatch();
    io.request.mockImplementation(async (_, init) => reply(JSON.parse(init.body).taskId));
    io.save.mockRejectedValueOnce(new Error('disk full'));
    await resumeMediaNodeTask('n');
    expect(pending()[0]).toMatchObject({ taskId: 'a', taskIds: ['a', 'b'], mediaRecoveryState: 'delivery_pending' });
    expect(() => prepareMediaNodeGeneration('n')).toThrow();
    expect(useAppStore.getState().nodes.map((node) => node.data.filePath)).toEqual([undefined, 'b.png']);
    await resumeMediaNodeTask('n');
    checkQueries();
    expect(pending()).toHaveLength(0);
    expect(io.save.mock.calls.map(([url]) => url)).toEqual([png('a'), png('b'), png('a')]);
    expect(useAppStore.getState().nodes.map((node) => node.data.filePath)).toEqual(['a.png', 'b.png']);
  });
  it.each(['断网', '任务号不符'])('有成功项但另一项%s时不能完成整批', async (failure) => {
    restoreOldBatch();
    let interrupted = true;
    io.request.mockImplementation(async (_, init) => {
      const { taskId } = JSON.parse(init.body);
      if (interrupted && taskId === 'b') {
        if (failure === '断网') throw new Error('network interrupted');
        return reply('foreign');
      }
      return reply(taskId);
    });
    await resumeMediaNodeTask('n');
    expect(pending()[0]).toMatchObject({ taskIds: ['a', 'b'], mediaRecoveryState: 'query_paused' });
    expect(io.save).not.toHaveBeenCalled();
    interrupted = false;
    await resumeMediaNodeTask('n');
    checkQueries();
    expect(io.save.mock.calls.map(([url]) => url)).toEqual([png('a'), png('b')]);
    expect(pending()).toHaveLength(0);
  });
});
