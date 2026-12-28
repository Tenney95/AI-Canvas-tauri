import { describe, expect, it, vi } from 'vitest';
import type { WorkflowDefinition } from '../../src/types';
import { presetCloudWorkflowId, workflowExecution } from '../../src/services/workflowExecutionService';
import { createAutodlH3WorkflowManifest } from '../../src/services/workflowApi/autodlWorkflowManifest';
import { createWorkflowApiDraft } from '../../src/services/workflowApi/workflowApiDefinition';
import { mediaProviderRegistry } from '../../src/services/ai/mediaProviderRegistry';
import { dispatchCloudMedia, dispatchRegisteredMedia, resolveCloudMediaRoute } from '../../src/services/ai/mediaGenerationDispatch';

const api = vi.hoisted(() => vi.fn());
const runningHub = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/workflowApi/workflowApiAdapter', async (original) => ({
  ...await original<typeof import('../../src/services/workflowApi/workflowApiAdapter')>(), executeWorkflowApiMedia: api,
}));
vi.mock('../../src/services/ai/providers/runninghubWorkflow', async (original) => ({
  ...await original<typeof import('../../src/services/ai/providers/runninghubWorkflow')>(), executeRunningHubWorkflow: runningHub,
}));

const workflow: WorkflowDefinition = {
  id: 'wf', name: '测试工作流', category: 'ai-video', fileName: '', fileContent: '', createdAt: 1,
};
const input = { prompt: '海浪', rawWorkflowPrompt: '海浪', references: [] };
const params = { prompt: '原始输入', model: 'workflow-api/wf', provider: 'workflow-api', workflowId: 'wf', nodeId: 'target' };

describe('媒体分发与兼容性', () => {
  it('快捷指令保留工作流 API 的原有提交路由，不接受同名的本地工作流', () => {
    const installed: WorkflowDefinition = {
      ...workflow, adapterType: 'workflow-api', workflowApi: createAutodlH3WorkflowManifest('test'),
    };
    const selection = workflowExecution(installed);
    const id = presetCloudWorkflowId('ai-video', selection, [installed]);
    expect(id).toBe(installed.id);
    expect(resolveCloudMediaRoute('video', selection.provider, [installed].find(item => item.id === id)))
      .toMatchObject({ adapter: 'workflow-api', id });
    expect(presetCloudWorkflowId('ai-video', selection, [workflow])).toBeUndefined();
    expect(presetCloudWorkflowId('ai-video', selection, [{ ...installed, workflowApi: undefined }])).toBeUndefined();
  });

  it.each(['image', 'video', 'audio'] as const)('%s 区分旧本地工作流、RunningHub 和工作流 API', (kind) => {
    expect(resolveCloudMediaRoute(kind, 'comfyui', workflow)).toBeUndefined();
    expect(resolveCloudMediaRoute(kind, 'runninghubwf', workflow)).toBeUndefined();
    for (const adapterType of ['unknown', '', null]) {
      expect(() => resolveCloudMediaRoute(kind, 'comfyui', { ...workflow, adapterType: adapterType as never }))
        .toThrow('工作流定义缺失或执行类型不支持');
    }
    expect(() => resolveCloudMediaRoute(kind, 'runninghubwf', { ...workflow, adapterType: 'comfyui' }))
      .toThrow('工作流定义缺失或执行类型不支持');
    expect(resolveCloudMediaRoute(kind, 'comfyui', { ...workflow, adapterType: 'comfyui' })).toBeUndefined();
    expect(resolveCloudMediaRoute(kind, 'runninghubwf', { ...workflow, adapterType: 'runninghub' }))
      .toEqual({ adapter: 'runninghub', id: 'wf' });
    expect(() => resolveCloudMediaRoute(kind, 'workflow-api', workflow))
      .toThrow(kind === 'video' ? '工作流定义缺失或执行类型不支持' : '请先配置并选择工作流 API');
  });

  it.each([1, 2])('视频工作流 v%i 使用原模板的参数覆盖规则并只提交一次', async (version) => {
    const { manifest } = createWorkflowApiDraft();
    manifest.parameters = { duration: { type: 'integer' } };
    const route = resolveCloudMediaRoute('video', 'workflow-api', {
      ...workflow, adapterType: 'workflow-api', workflowApi: version === 2 ? manifest : createAutodlH3WorkflowManifest('test'),
    })!;
    const signal = new AbortController().signal;
    const beforeSubmit = vi.fn();
    const workflowApiTaskContext = { projectId: 'p', conversationId: 'c', messageId: 'm', deliveryMode: 'both' as const };
    const result = { url: 'asset://video', workflowApiTaskId: 'original', workflowApiOutputs: [{ url: 'asset://video', kind: 'video' }] };
    const workflowInputs = Object.freeze({ 'workflow::duration': '5' });
    api.mockResolvedValueOnce(result);
    const received = await dispatchCloudMedia({ ...input, route, kind: 'video', signal, beforeSubmit,
      params: { ...params, workflowInputs, workflowApiTaskContext, seedanceDuration: 12, seedanceResolution: '480p', seedanceRatio: '1:1' } });
    expect(received).toBe(result);
    expect(api).toHaveBeenCalledExactlyOnceWith({
      workflowId: 'wf', nodeId: 'target', prompt: '海浪', taskContext: workflowApiTaskContext, beforeSubmit,
      inputs: version === 2 ? { duration: 5 } : { duration: 12, resolution: '480p', ratio: '1:1' },
      references: { image: [], video: [], audio: [] },
    }, signal);
    expect(beforeSubmit).not.toHaveBeenCalled();
    expect(runningHub).not.toHaveBeenCalled();
  });

  it('RunningHub 保留原始守卫、候选顺序和全部输出，出错不换通道', async () => {
    const route = resolveCloudMediaRoute('image', 'runninghubwf', { ...workflow, adapterType: 'runninghub' })!;
    const beforeSubmit = vi.fn();
    const signal = new AbortController().signal;
    const request = { ...input, kind: 'image' as const, route, params: { ...params, provider: 'runninghubwf' },
      imageUrls: ['asset://second', 'asset://first'], signal, beforeSubmit };
    const outputs = [{ url: 'asset://b', kind: 'image' }, { url: 'asset://a', kind: 'image' }];
    runningHub.mockResolvedValueOnce(outputs).mockRejectedValueOnce(new Error('回执未知'));
    expect(await dispatchCloudMedia(request)).toEqual({ url: outputs[0].url, runninghubOutputs: outputs });
    expect(runningHub).toHaveBeenCalledWith(expect.objectContaining({
      references: { image: request.imageUrls, video: [], audio: [] },
    }), signal, beforeSubmit);
    await expect(dispatchCloudMedia(request)).rejects.toThrow('回执未知');
    expect(runningHub).toHaveBeenCalledTimes(2);
    expect(api).not.toHaveBeenCalled();
  });

  it('通过厂商别名路由时保留原连接、原提示和提交守卫', async () => {
    const generateAudio = vi.fn().mockResolvedValue({ url: 'asset://result.wav' });
    const unregister = mediaProviderRegistry.register({ providerId: 'audio-alias', capabilities: ['audio'], generateAudio });
    const request = { params: { prompt: '原始', model: 'general/voice', provider: 'general' }, prompt: '原始',
      signal: new AbortController().signal, beforeSubmit: vi.fn(), referenceAudioUrls: [] };
    try {
      await expect(dispatchRegisteredMedia('audio', 'audio-alias', () => request)).resolves.toEqual({ url: 'asset://result.wav' });
      expect(generateAudio).toHaveBeenCalledExactlyOnceWith(request);
      expect(request.beforeSubmit).not.toHaveBeenCalled();
    } finally { unregister(); }
  });

  it('仅无对应能力时允许走其他协议，已命中的厂商抛错或返回空值都不回退', async () => {
    const generateAudio = vi.fn().mockRejectedValueOnce(new Error('提交未知')).mockReturnValueOnce(undefined);
    const unregister = mediaProviderRegistry.register({ providerId: 'test-media', capabilities: ['audio'], generateAudio });
    const request = { prompt: '海浪', params: { prompt: '海浪', model: 'test', provider: 'test-media' } };
    try {
      const prepareImage = vi.fn(() => ({ ...request, imageUrls: [], requestedCount: 1 }));
      expect(dispatchRegisteredMedia('image', 'test-media', prepareImage)).toBeUndefined();
      expect(prepareImage).not.toHaveBeenCalled();
      const prepareAudio = () => ({ ...request, referenceAudioUrls: [] });
      await expect(dispatchRegisteredMedia('audio', 'test-media', prepareAudio)).rejects.toThrow('提交未知');
      await expect(dispatchRegisteredMedia('audio', 'test-media', prepareAudio)).resolves.toBeUndefined();
      expect(generateAudio).toHaveBeenCalledTimes(2);
    } finally { unregister(); }
  });
});
