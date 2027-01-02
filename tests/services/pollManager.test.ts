/**
 * pollManager — 回归测试：polling runtime hot reload identity。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';
import {
  getPendingTaskCoveredNodeIds,
  getNativeMediaNodeRecovery,
  getNativeVideoRecoveryDiagnostic,
  clearNativeMediaNodeRecovery,
  refreshNativeMediaNodeRecovery,
  listNativeMediaNodeImages,
  revealNativeMediaNodeImage,
  getPendingTasksForProject,
  readPendingMediaTaskViews,
  registerPendingTaskContextGuard,
  getMediaTaskSnapshot,
  hasPendingMessageMediaTask,
  initializeMediaTaskSnapshot,
  subscribeMediaTasks,
  createOrReusePollManagerRuntime,
  resumePendingTasks,
  savePendingTask,
  pauseVideoNodeTaskOnTimeout,
  prepareVideoNodeGeneration,
  resumeVideoNodeTask,
  bindMediaTaskContext,
  completeMediaNodeTask,
  removeFailedMediaTask,
  getMediaTaskReceipt,
  pauseMediaTask,
  registerMediaNodeOperation,
  registerNodePolling,
  cancelNodePolling,
  cleanupNodePolling,
  stopPollingForDeletedProjects,
  removePendingTask,
  resumeMediaNodeTask,
  reviewNativeMediaFromNode,
  resumeNativeMediaFromNode,
  resumeNativeMediaLocalDelivery,
  resumeRunningHubNodeTask,
  readVideoEditorTransitionTaskResult,
  updatePendingTask,
  type PendingTask,
} from '../../src/services/pollManager';
import { PollTimeoutError, PollTaskFailedError } from '../../src/services/pollTask';
import { isVideoAutoResuming, scheduleVideoAutoResume } from '../../src/services/ai/polling/videoAutoResume';
import { HttpResponseError } from '../../src/services/ai/httpUtils';
import { useAppStore } from '../../src/store/useAppStore';
import type { CanvasContext } from '../../src/types/project';
import type { NativeMediaTaskRecord } from '../../src/services/indexedDb/nativeMediaTaskRepository';
import * as fileService from '../../src/services/fileService';
import * as tauriCore from '@tauri-apps/api/core';
import { registerRuntimeIdentityTests } from './pollManager/runtimeIdentity';
import { registerGenerationDeliveryTests } from './pollManager/generationTaskDelivery';

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(),
}));

beforeEach(async () => {
  const native = await vi.importActual<typeof import('@tauri-apps/api/core')>('@tauri-apps/api/core');
  vi.mocked(tauriCore.invoke).mockReset().mockImplementation(native.invoke);
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'project-1', projectLoadStatus: 'ready',
    projects: [{ id: 'project-1', name: 'project', createdAt: 1, updatedAt: 1 }] });
});

describe('同名副本与对话占位', () => {
  it('两个项目复制了同一尝试和任务号时，过时的无项目回调不能改写任何一条', () => {
    const base = { nodeId: 'same', nodeType: 'ai-image', taskId: 'remote', submitted: true,
      provider: 'general', taskType: 'custom-protocol', attemptId: 'cloned' } as const;
    const first = savePendingTask({ ...base, projectId: 'project-1' });
    savePendingTask({ ...base, projectId: 'project-2' });
    expect(updatePendingTask('same', { taskId: 'wrong' }, 'remote', 'cloned')).toBeUndefined();
    removePendingTask('same', 'remote', 'cloned');
    useAppStore.setState({ currentProjectId: 'project-2' });
    pauseMediaTask(first, undefined, 'delivery_pending');
    expect(getPendingTasksForProject('project-1')).toEqual([expect.objectContaining({ ...first, mediaRecoveryState: 'delivery_pending' })]);
    expect(getPendingTasksForProject('project-2')).toEqual([expect.objectContaining(base)]);
    expect(getPendingTasksForProject('project-2')[0].mediaRecoveryState).toBeUndefined();
  });

  it.each(['custom-protocol', 'comfyui', 'workflow-api', 'runninghub-model'] as const)(
    '删除 %s 的画布占位后只保留原消息和同一次提交，未确认的候选不重投', async (taskType) => {
      const context = { projectId: 'project-1', conversationId: 'chat-1', messageId: 'original', deliveryMode: 'both' as const };
      const receipt = savePendingTask({ projectId: 'project-1', nodeId: 'placeholder', nodeType: 'ai-image',
        provider: 'general', taskType, submitted: false, taskId: '', expectedImageOutputs: 4, mediaSubmissionUncertain: true,
        ...(taskType === 'workflow-api' ? { workflowApiMessage: context }
          : taskType === 'runninghub-model' ? { runninghubMessage: context }
            : { mediaContext: { ...context, deliveryMode: 'node+message', canvasNodeId: 'placeholder' } }),
      });
      cancelNodePolling(receipt.nodeId, { deletedFrom: 'project-1' });
      const [pending] = getPendingTasksForProject('project-1');
      expect(pending).toMatchObject({ ...receipt, submitted: false, expectedImageOutputs: 4 });
      expect(pending.mediaContext ?? pending.workflowApiMessage ?? pending.runninghubMessage).toEqual({
        ...context, deliveryMode: pending.mediaContext ? 'message' : 'chat',
      });
      expect(getPendingTaskCoveredNodeIds([], [pending])).toEqual(new Set());
      await expect(resumeMediaNodeTask(receipt.nodeId, undefined, receipt)).rejects.toMatchObject({ reason: 'submit_unknown' });
      expect(getPendingTasksForProject('project-1')).toEqual([pending]);
    });
});

describe('新画布异步任务提交边界', () => {
  it.each(['apimart', 'apimart-flow-music', 'dreamina', 'volcengine', 'runninghub-workflow', 'runninghub-model', 'workflow-api'] as const)(
    '%s 提交前失败关闭，保留已有旧任务', (taskType) => {
      savePendingTask({ projectId: 'old-project', nodeId: 'old-node', nodeType: 'ai-image', provider: 'apimart',
        taskId: 'paid-old-task', taskType: 'apimart', submitted: true });
      const old = localStorage.getItem('ai_canvas_pending_tasks');
      useAppStore.setState({ projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1,
        projectId: 'p', projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: 'run' } });
      expect(() => savePendingTask({ projectId: 'project-1', nodeId: 'new-node', nodeType: 'ai-image', provider: taskType,
        taskId: '', taskType, submitted: false })).toThrow('未提交请求');
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(old);
      // 前台切到新画布不改变旧项目后台请求的存储语义。
      expect(() => savePendingTask({ projectId: 'old-project', nodeId: 'old-background', nodeType: 'ai-image', provider: taskType,
        taskId: '', taskType, submitted: false })).not.toThrow();
      expect(() => savePendingTask({ projectId: 'project-1', nodeId: 'comfy-text', nodeType: 'ai-text', provider: 'comfyui',
        taskId: '', taskType: 'comfyui', submitted: false })).not.toThrow();
    },
  );

  it.each(['success', 'failed', 'changed', 'no-proof'])('新画布短查超时后只自动查询有证明的原视频，处理 %s', async (outcome) => {
    const operationId = crypto.randomUUID();
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: operationId };
    const receipt: NativeMediaTaskRecord = { projectId: `media-task:${operationId}`, kind: 'native-media-task-v1', operationId,
      ownerProjectId: context.projectId, canvasId: context.canvasId, canvasEpoch: 1, projectEpoch: 1, episodeId: null, nodeId: 'video',
      category: 'video', inputFingerprint: 'a'.repeat(64), providerConfigId: 'apimart', providerBase: 'https://example.test', status: 'submitted',
      submissionKind: 'async', recovery: { kind: 'general-protocol', serverId: 'fixture-video',
        credentialProof: outcome === 'no-proof' ? undefined : 'a'.repeat(64) },
      sourceCanvasRevision: 0, remoteTaskId: 'paid-once', lease: 'lease', revision: 1, createdAt: 1, updatedAt: 1 };
    useAppStore.setState({ projectExecutionContext: context, nodes: [{ id: 'video', type: 'ai-video', position: { x: 0, y: 0 },
      data: { label: '视频', type: 'ai-video', status: 'loading' } }] });
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const dispatcher = await import('../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    const video = await import('../../src/services/ai/nativeMedia/nativeVideoSubmission');
    const list = vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([receipt]);
    const inspect = vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(receipt);
    const input = vi.spyOn(video, 'assertNativeVideoSubmissionInput').mockResolvedValue(undefined);
    const resume = vi.spyOn(dispatcher, 'resumeNativeVolcengineTask').mockRejectedValueOnce(new PollTimeoutError())
      .mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementationOnce(async () => {
        if (outcome === 'failed') {
          receipt.status = 'failed';
          throw new PollTaskFailedError('private');
        }
        receipt.status = 'delivered';
        useAppStore.getState().updateNodeDataTransient('video', { status: 'success', videoUrl: 'asset://paid-once.mp4' });
      });
    vi.useFakeTimers();
    try {
      await resumeNativeMediaLocalDelivery(context.canvasId);
      expect(isVideoAutoResuming(context.canvasId, 'video')).toBe(outcome !== 'no-proof');
      receipt.revision = 2;
      if (outcome === 'changed') receipt.remoteTaskId = 'another-task';
      await vi.advanceTimersByTimeAsync(4999);
      expect(resume).toHaveBeenCalledTimes(outcome === 'no-proof' ? 0 : 1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(isVideoAutoResuming(context.canvasId, 'video')).toBe(false);
      expect(resume).toHaveBeenCalledTimes(outcome === 'no-proof' ? 0 : outcome === 'changed' ? 1 : 3);
      if (outcome === 'changed' || outcome === 'no-proof') return;
      expect(resume).toHaveBeenLastCalledWith(operationId, expect.any(AbortSignal), {
        expectedSubmission: { lease: 'lease', revision: 2 }, allowUnstartedStage: false });
      expect(getNativeMediaNodeRecovery('video')).toBeUndefined();
      expect(useAppStore.getState().nodes[0].data).toMatchObject(outcome === 'failed'
        ? { status: 'error', error: '生成失败' } : { status: 'success', videoUrl: 'asset://paid-once.mp4' });
    } finally {
      vi.useRealTimers();
      input.mockRestore(); resume.mockRestore(); inspect.mockRestore(); list.mockRestore();
      clearNativeMediaNodeRecovery(context, 'video');
    }
  });

  it('原生视频人工诊断按原回执区分缺 Key、凭据变化和自动查询到期', async () => {
    const operationId = crypto.randomUUID();
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: operationId };
    const receipt: NativeMediaTaskRecord = { projectId: `media-task:${operationId}`, kind: 'native-media-task-v1', operationId,
      ownerProjectId: context.projectId, canvasId: context.canvasId, canvasEpoch: 1, projectEpoch: 1, episodeId: null, nodeId: 'video',
      category: 'video', inputFingerprint: 'a'.repeat(64), providerConfigId: 'apimart', providerBase: 'https://example.test', status: 'submitted',
      sourceCanvasRevision: 0, remoteTaskId: 'remote-id', lease: 'lease', revision: 1, createdAt: 1, updatedAt: 1 };
    useAppStore.setState({ projectExecutionContext: context, nodes: [{ id: 'video', type: 'ai-video', position: { x: 0, y: 0 },
      data: { label: '视频', type: 'ai-video', status: 'loading' } }] });
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const inspect = vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(receipt);
    const list = vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([]);
    const release = registerMediaNodeOperation('video', false, false);
    const show = (cause: Error) => refreshNativeMediaNodeRecovery(context, 'video', operationId, undefined,
      new Error('原媒体任务已保留', { cause }));
    vi.useFakeTimers();
    try {
      await show(new Error('该模型所在的连接还没有填写 API Key，请在「设置 → API Key」中补填后重试'));
      expect(getNativeVideoRecoveryDiagnostic('video')).toEqual({ kind: 'missing_key' });
      await show(new Error('原账户的 API Key 已变化，请恢复原凭据后继续查询'));
      expect(getNativeVideoRecoveryDiagnostic('video')).toEqual({ kind: 'credential_changed' });
      await show(new PollTimeoutError());
      await vi.advanceTimersByTimeAsync(7_200_000);
      expect(isVideoAutoResuming(context.canvasId, 'video')).toBe(false);
      expect(getNativeVideoRecoveryDiagnostic('video')).toEqual({ kind: 'auto_expired' });
      await show(new HttpResponseError(403, 'privileged upstream message'));
      expect(getNativeVideoRecoveryDiagnostic('video')).toEqual({ kind: 'http', httpStatus: 403 });
      expect(JSON.stringify(useAppStore.getState().nodes)).not.toContain('privileged');
    } finally {
      vi.useRealTimers();
      release();
      await vi.dynamicImportSettled();
      clearNativeMediaNodeRecovery(context, 'video');
      list.mockRestore();
      inspect.mockRestore();
    }
  });

  it('原生视频初查与手动续查只保留原回执的安全诊断，不串到其他画布或新操作', async () => {
    const operationId = process.env.SHARED_VIDEO_NONCE ?? crypto.randomUUID();
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: 'original-run' };
    const receipt: NativeMediaTaskRecord = { projectId: `media-task:${operationId}`, kind: 'native-media-task-v1', operationId,
      ownerProjectId: context.projectId, canvasId: context.canvasId, canvasEpoch: 1, projectEpoch: 1, episodeId: null, nodeId: 'video',
      category: 'video', inputFingerprint: 'a'.repeat(64), providerConfigId: 'apimart', providerBase: 'https://example.test', status: 'submitted',
      sourceCanvasRevision: 0, remoteTaskId: 'remote-id', lease: 'lease', revision: 1, createdAt: 1, updatedAt: 1 };
    useAppStore.setState({ projectExecutionContext: context, nodes: [{ id: 'video', type: 'ai-video', position: { x: 0, y: 0 },
      data: { label: '视频', type: 'ai-video', status: 'loading' } }] });
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const dispatcher = await import('../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    const list = vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([receipt]);
    const inspect = vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(receipt);
    const resume = vi.spyOn(dispatcher, 'resumeNativeVolcengineTask').mockRejectedValue(new Error('private-token',
      { cause: new HttpResponseError(403, '模型结果下载失败 private-url') }));
    try {
      const diagnostic = () => getNativeVideoRecoveryDiagnostic('video');
      const show = (cause?: Error) => refreshNativeMediaNodeRecovery(context, 'video', operationId, undefined,
        cause && new Error('原媒体任务已保留', { cause }));
      expect(await show(new Error('无法建立网络连接'))).toBe('paused');
      expect(diagnostic()).toEqual({ kind: 'network' });
      await show();
      expect(diagnostic()).toEqual({ kind: 'network' });
      await show(new Error('万象查询响应与原任务 ID 不一致，任务已保留，请继续查询原任务'));
      expect(diagnostic()).toEqual({ kind: 'task_mismatch' });
      await show(new Error('原媒体输入或画布已变化'));
      expect(diagnostic()).toEqual({ kind: 'canvas_changed' });
      const inputChanged = new Error('原媒体节点或参考素材已变化，结果已保留');
      inputChanged.name = 'NativeMediaInputChanged';
      await show(inputChanged);
      expect(diagnostic()).toEqual({ kind: 'canvas_changed' });
      await show(new Error('private-token'));
      expect(diagnostic()).toEqual({ kind: 'query_incomplete' });
      await expect(resumeNativeMediaFromNode('video', operationId)).rejects.toThrow('private-token');
      expect(resume).toHaveBeenCalledExactlyOnceWith(operationId, expect.any(AbortSignal), { allowUnstartedStage: false });
      expect(diagnostic()).toEqual({ kind: 'persistence', failureKind: 'http', httpStatus: 403 });
      expect(JSON.stringify(useAppStore.getState().nodes)).not.toContain('private-');
      if (process.env.SHARED_VIDEO_NONCE) console.info('SHARED_VIDEO', getNativeMediaNodeRecovery('video'), diagnostic()?.kind);
      useAppStore.setState({ projectExecutionContext: { ...context, runtimeEpoch: 'other-run' } });
      expect(diagnostic()).toBeUndefined();
      useAppStore.setState({ projectExecutionContext: context });
      // 画布重新打开时的短查也走原任务，查询失败后只投影分类，不能以创建请求替代。
      receipt.submissionKind = 'async';
      receipt.recovery = { kind: 'general-protocol', serverId: 'fixture-video', credentialProof: 'a'.repeat(64) };
      const video = await import('../../src/services/ai/nativeMedia/nativeVideoSubmission');
      const input = vi.spyOn(video, 'assertNativeVideoSubmissionInput').mockResolvedValue(undefined);
      try {
        resume.mockClear().mockRejectedValueOnce(new Error('媒体下载等待超时，请继续取回原结果'));
        await resumeNativeMediaLocalDelivery(context.canvasId);
        expect(resume).toHaveBeenCalledExactlyOnceWith(operationId, expect.any(AbortSignal),
          expect.objectContaining({ expectedSubmission: { lease: receipt.lease, revision: receipt.revision } }));
        expect(diagnostic()).toEqual({ kind: 'persistence', failureKind: 'timeout' });
        expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', mediaTaskState: 'paused' });
      } finally { input.mockRestore(); }
      receipt.localResults = [{ category: 'video', relativePath: `media/${'b'.repeat(64)}.mp4`, bytes: 12, sha256: 'b'.repeat(64) }];
      expect(await show(new Error('写回失败 private-path'))).toBe('delivery_pending');
      expect(diagnostic()).toEqual({ kind: 'delivery_incomplete' });
      const files = await import('../../src/services/ai/nativeMedia/nativeMediaLocalResult');
      const read = vi.spyOn(files, 'readNativeMediaLocalResult').mockRejectedValue(new Error('存储探测繁忙，请稍后重试'));
      const check = vi.spyOn(video, 'assertNativeVideoSubmissionInput').mockResolvedValue(undefined);
      try {
        resume.mockClear();
        await resumeNativeMediaLocalDelivery(context.canvasId);
        expect(read).toHaveBeenCalledExactlyOnceWith(context.canvasId, receipt.localResults[0],
          expect.objectContaining({ retryVideoDownload: true, signal: expect.any(AbortSignal) }));
        expect(resume).not.toHaveBeenCalled();
        expect(diagnostic()).toMatchObject({ kind: 'persistence', failureKind: 'storage_busy' });
      } finally { read.mockRestore(); check.mockRestore(); }
      inspect.mockResolvedValue({ ...receipt, operationId: 'new-operation' });
      await refreshNativeMediaNodeRecovery(context, 'video', 'new-operation');
      expect(diagnostic()).toBeUndefined();
    } finally {
      clearNativeMediaNodeRecovery(context, 'video');
      list.mockRestore(); inspect.mockRestore(); resume.mockRestore();
    }
  });

  it('重开原生画布时结束已中断的普通文本等待，保留原文和仍有运行资格的节点', async () => {
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: 'text-run' };
    const text = (id: string, patch: Partial<BaseNodeData> = {}) => ({
      id, type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text' as const,
        label: '正文', status: 'loading' as const, output: '上一稿', provider: 'general', ...patch },
    });
    useAppStore.setState({ projectExecutionContext: context, nodes: [
      text('interrupted'), text('source', { type: 'source-text', role: 'source' }),
      text('markdown', { type: 'ai-markdown', role: 'source' }), text('importing', { role: 'source', provider: undefined }),
      text('active'), text('workflow', { workflowId: 'wf' }),
      text('cloud', { provider: 'runninghub' }), text('resolved', { status: 'success' }),
    ] });
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const auto = await import('../../src/services/ai/nativeMedia/nativeMediaAutoDelivery');
    vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([]);
    vi.spyOn(auto, 'resumeNativeMediaLocalResults').mockResolvedValue(undefined);
    const release = registerMediaNodeOperation('active', true, false);
    try {
      await resumePendingTasks('project-1');
      const nodes = useAppStore.getState().nodes;
      for (const node of nodes.slice(0, 3)) {
        expect(node.data).toMatchObject({ status: 'error', output: '上一稿', error: expect.stringContaining('避免重复生成') });
      }
      expect(nodes.slice(3).map((node) => node.data.status)).toEqual(['loading', 'loading', 'loading', 'loading', 'success']);
      expect(getPendingTasksForProject('project-1')).toEqual([]);
    } finally { release(); }
  });

  it('打开原画布时为非工作流的原任务恢复查询入口，并禁止续查发起未开始的阶段', async () => {
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: 'original-run' };
    const receipt: NativeMediaTaskRecord = { projectId: 'media-task:test-operation', kind: 'native-media-task-v1', operationId: 'test-operation',
      ownerProjectId: context.projectId, canvasId: context.canvasId, canvasEpoch: 1, projectEpoch: 1, episodeId: null, nodeId: 'video',
      category: 'video', inputFingerprint: 'a'.repeat(64), providerConfigId: 'volcengine', providerBase: 'https://example.test', status: 'submitted',
      sourceCanvasRevision: 0, remoteTaskId: 'remote-id', lease: 'lease', revision: 1, createdAt: 1, updatedAt: 1 };
    useAppStore.setState({ projectExecutionContext: context, nodes: [{ id: 'video', type: 'ai-video', position: { x: 0, y: 0 },
      data: { label: '视频', type: 'ai-video', status: 'loading' } }] });
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const dispatcher = await import('../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    const auto = await import('../../src/services/ai/nativeMedia/nativeMediaAutoDelivery');
    const list = vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([receipt]);
    const inspect = vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(receipt);
    const autoDeliver = vi.spyOn(auto, 'resumeNativeMediaLocalResults').mockResolvedValue(undefined);
    const resume = vi.spyOn(dispatcher, 'resumeNativeVolcengineTask').mockImplementation(async () => {
      receipt.status = 'delivered';
      useAppStore.getState().updateNodeDataTransient('video', { status: 'success' });
    });
    try {
      await resumePendingTasks('project-1');
      expect(useAppStore.getState().nodes[0].data).toMatchObject({ mediaTaskState: 'paused', status: 'idle' });
      expect(getNativeMediaNodeRecovery('video')).toBe(receipt.operationId);
      expect(resume).not.toHaveBeenCalled();
      await expect(resumeNativeMediaFromNode('other-node', receipt.operationId)).rejects.toThrow('原媒体任务已变化');
      useAppStore.setState({ projectExecutionContext: { ...context, runtimeEpoch: 'other-run' } });
      await expect(resumeNativeMediaFromNode('video', receipt.operationId)).rejects.toThrow('原媒体任务已变化');
      useAppStore.setState({ projectExecutionContext: context });
      const pollingSignal = registerNodePolling('video');
      try {
        await expect(resumeNativeMediaFromNode('video', receipt.operationId)).rejects.toThrow('正在处理');
        expect(resume).not.toHaveBeenCalled();
      } finally {
        cleanupNodePolling('video', pollingSignal, false);
      }
      await resumeNativeMediaFromNode('video', receipt.operationId);
      expect(resume).toHaveBeenCalledExactlyOnceWith(receipt.operationId, expect.any(AbortSignal), { allowUnstartedStage: false });
      expect(getNativeMediaNodeRecovery('video')).toBeUndefined();
    } finally {
      list.mockRestore(); inspect.mockRestore(); resume.mockRestore(); autoDeliver.mockRestore();
    }
  });

  it.each(['保留上一轮预览', '保存期间另选视频'] as const)('手动续存已落盘的 ComfyUI 视频时显示保存中，%s', async (action) => {
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: 'video-run' };
    const operationId = crypto.randomUUID(), sha256 = 'a'.repeat(64);
    const file = { category: 'video' as const, relativePath: `media/${sha256}.mp4`, sha256, bytes: 320 };
    const record: NativeMediaTaskRecord = { projectId: 'media-task:' + operationId, kind: 'native-media-task-v1', operationId,
      ownerProjectId: context.projectId, canvasId: context.canvasId, canvasEpoch: 1, projectEpoch: 1, episodeId: null, nodeId: 'video',
      category: 'video', inputFingerprint: 'b'.repeat(64), providerConfigId: 'comfyui',
      providerBase: 'http://127.0.0.1:8188', status: 'submitted', submissionKind: 'async', sourceCanvasRevision: 0,
      remoteTaskId: 'original-prompt', lease: 'lease', revision: 1, createdAt: 1, updatedAt: 1,
      localResults: [file], resultRelativePath: file.relativePath };
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const local = await import('../../src/services/ai/nativeMedia/nativeMediaLocalResult');
    const query = vi.spyOn(await import('../../src/services/ai/nativeMedia/nativeComfyRecovery'), 'resumeNativeComfyTask');
    vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([record]);
    vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(record);
    vi.spyOn(repository, 'claimNativeMediaRecovery').mockResolvedValue(record);
    vi.spyOn(await import('../../src/services/ai/nativeMedia/nativeMediaAutoDelivery'), 'resumeNativeMediaLocalResults').mockResolvedValue();
    const read = vi.spyOn(local, 'readNativeMediaLocalResult').mockImplementation(async () => {
      expect(useAppStore.getState().nodes[0].data.mediaTaskStage).toBe('saving');
      if (action === '保存期间另选视频') {
        useAppStore.getState().updateNodeDataTransient('video', { status: 'success', videoUrl: 'selected.mp4' });
      }
    });
    const commit = vi.fn(async () => {
      useAppStore.getState().updateNodeDataTransient('video', { status: 'success', videoUrl: file.relativePath,
        relativePath: file.relativePath, artifactId: `native-media-${operationId}` });
    });
    useAppStore.setState({ projectExecutionContext: context, commitNativeMediaResult: commit,
      nodes: [{ id: 'video', type: 'ai-video', position: { x: 0, y: 0 },
        data: { type: 'ai-video', label: '视频', status: 'idle', videoUrl: 'previous-preview.mp4' } }] });
    try {
      await refreshNativeMediaNodeRecovery(context, 'video', operationId);
      const resume = resumeNativeMediaFromNode('video', operationId);
      if (action === '保存期间另选视频') {
        await expect(resume).rejects.toThrow();
        expect(commit).not.toHaveBeenCalled();
        expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('selected.mp4');
        expect(query).not.toHaveBeenCalled();
        return;
      }
      await resume;
      expect(read).toHaveBeenCalledExactlyOnceWith(context.canvasId, file);
      expect(commit).toHaveBeenCalledExactlyOnceWith(record, file.relativePath, context, expect.any(AbortSignal), 'adopt-saved-comfy-video');
      expect(useAppStore.getState().nodes[0].data.artifactId).toBe(`native-media-${operationId}`);
      expect(useAppStore.getState().nodes[0].data.videoUrl).toBe(file.relativePath);
      expect(query).not.toHaveBeenCalled();
      expect(getNativeMediaNodeRecovery('video')).toBeUndefined();
    } finally { clearNativeMediaNodeRecovery(context, 'video', operationId); }
  });

  function seedSavedImageBatch() {
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-fixture',
      projectEpoch: 3, canvasId: 'project-1', canvasEpoch: 2, canvasRevision: 4, episodeId: null, runtimeEpoch: 'image-run' };
    const rootRef = 'r2-11111111-1111-4111-8111-111111111111';
    const files = ['a', 'b'].map((letter) => {
      const sha256 = letter.repeat(64);
      return { relativePath: `media/${sha256}.png`, bytes: 20, sha256 };
    });
    const operationId = '22222222-2222-4222-8222-222222222222';
    const receipt: NativeMediaTaskRecord = {
      projectId: 'media-task:' + operationId, operationId, kind: 'native-media-task-v1',
      ownerProjectId: context.projectId, canvasId: context.canvasId, episodeId: null, nodeId: 'image',
      projectEpoch: 3, canvasEpoch: 2, sourceCanvasRevision: 1, category: 'image', fingerprintScheme: 'media-input-v3',
      inputFingerprint: 'd'.repeat(64), requestFingerprint: 'e'.repeat(64), protocolDigest: 'f'.repeat(64),
      modelRef: 'apimart/gpt-image-2.6-sunburst', providerConfigId: 'apimart', providerBase: 'https://example.test',
      status: 'submitted', lease: 'lease', revision: 1, createdAt: 1, updatedAt: 1, remoteTaskId: 'original',
      apimartImageBatch: { version: 1, requestedCount: 2,
        submissions: [{ id: operationId, state: 'submitted', taskIds: ['original'] }],
        tasks: [{ taskId: 'original', state: 'completed', results: files }] },
    };
    useAppStore.setState({ projectExecutionContext: context, nodes: [{ id: 'image', type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image', label: '图', prompt: '已经改过的提示词' } }] });
    return { context, files, operationId, receipt, rootRef };
  }

  it.each(['single', 'collection', 'mixed', 'apimart'] as const)('显式采用 %s 原图只交付本机回执，主图和候选沿用原顺序', async (kind) => {
    const { context, receipt, files, operationId } = seedSavedImageBatch();
    const selectedOrdinal = kind === 'single' ? 0 : 1;
    const savedImage = { ordinal: selectedOrdinal, sha256: files[selectedOrdinal]!.sha256 };
    const localResults = files.map((file) => ({ ...file, category: 'image' as const }));
    const audioDigest = 'c'.repeat(64);
    const record: NativeMediaTaskRecord = kind === 'apimart' ? receipt : {
      ...receipt, submissionKind: 'sync', apimartImageBatch: undefined, remoteTaskId: undefined, resultRelativePath: files[0]!.relativePath,
      ...(kind === 'single' ? { localResult: files[0]! } : { localResults: kind === 'mixed'
        ? [...localResults, { category: 'audio', sha256: audioDigest, bytes: 24, relativePath: `media/${audioDigest}.wav` }] : localResults }),
    };
    const claimed = { ...record, lease: 'new-lease', revision: record.revision + 1 };
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const recovery = await import('../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    vi.spyOn(fileService, 'isTauriEnv').mockReturnValue(true);
    vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(record);
    const claim = vi.spyOn(repository, 'claimNativeMediaRecovery').mockResolvedValue(claimed);
    const resume = vi.spyOn(recovery, 'resumeNativeVolcengineTask').mockResolvedValue();
    const commit = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({ commitNativeMediaResult: commit });
    try {
      await refreshNativeMediaNodeRecovery(context, 'image', operationId);
      await resumeNativeMediaFromNode('image', operationId, savedImage);
      expect(resume).not.toHaveBeenCalled();
      expect(claim).toHaveBeenCalledExactlyOnceWith(operationId, context, {
        expectedSubmission: { lease: record.lease, revision: record.revision }, signal: expect.any(AbortSignal),
      });
      expect(commit).toHaveBeenCalledExactlyOnceWith(claimed, files[0]!.relativePath, context, expect.any(AbortSignal), 'adopt-saved-image');
      expect(getNativeMediaNodeRecovery('image')).toBeUndefined();
    } finally { clearNativeMediaNodeRecovery(context, 'image', operationId); }
  });

  it('已选的原图摘要发生变化或原批次尚未结算时，保留原图且不转入查询', async () => {
    const { context, receipt, files, operationId } = seedSavedImageBatch();
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const recovery = await import('../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    vi.spyOn(fileService, 'isTauriEnv').mockReturnValue(true);
    const read = vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(receipt);
    vi.spyOn(repository, 'listNativeMediaTasks').mockResolvedValue([receipt]);
    const claim = vi.spyOn(repository, 'claimNativeMediaRecovery');
    const resume = vi.spyOn(recovery, 'resumeNativeVolcengineTask').mockResolvedValue();
    const coordinator = vi.spyOn(await import('../../src/services/ai/nativeMedia/nativeMediaAutoDelivery'), 'resumeNativeMediaLocalResults')
      .mockResolvedValue(undefined);
    const commit = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({ commitNativeMediaResult: commit });
    try {
      await refreshNativeMediaNodeRecovery(context, 'image', operationId);
      await expect(resumeNativeMediaFromNode('image', operationId, { ordinal: 1, sha256: files[0]!.sha256 })).rejects.toThrow();
      const partial: NativeMediaTaskRecord = { ...receipt, apimartImageBatch: {
        ...receipt.apimartImageBatch!, submissions: [{ id: operationId, state: 'submitted', taskIds: ['original', 'pending'] }],
        tasks: [receipt.apimartImageBatch!.tasks[0]!, { taskId: 'pending', state: 'submitted' }],
      } };
      read.mockResolvedValue(partial);
      await expect(resumeNativeMediaFromNode('image', operationId, { ordinal: 0, sha256: files[0]!.sha256 })).rejects.toThrow();
      expect(claim).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(coordinator).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(getNativeMediaNodeRecovery('image')).toBe(operationId);
    } finally { clearNativeMediaNodeRecovery(context, 'image', operationId); }
  });

  it('从原图片批次定位可核验的候选，文件变化或回执被替换时停止', async () => {
    const { context, files, operationId, receipt, rootRef } = seedSavedImageBatch();
    const repository = await import('../../src/services/indexedDb/nativeMediaTaskRepository');
    const project = await import('../../src/services/indexedDb/nativeProjectRepository');
    const fs = await import('../../src/services/fs/core');
    const inspect = vi.spyOn(repository, 'readAvailableNativeMediaTask').mockResolvedValue(receipt);
    const readTarget = vi.spyOn(project, 'readNativeOutputHistoryTarget').mockResolvedValue({
      project: { id: context.projectId, epoch: 3, storageRootRef: rootRef,
        storageBindings: [{ rootRef, folderName: 'fixture', sourceRecordIds: [], source: 'project-managed' }] },
      canvas: { id: context.canvasId, epoch: 2, episodeId: null, storageRootRef: rootRef },
    });
    const desktop = vi.spyOn(fileService, 'isTauriEnv').mockReturnValue(true);
    const directory = vi.spyOn(fs, 'getProjectDataDir').mockResolvedValue('/fixture');
    const asset = vi.spyOn(fs, 'getAssetUrlFromPath').mockImplementation(async (path) => `asset://localhost/${encodeURIComponent(path)}`);
    const reveal = vi.spyOn(fileService, 'revealFileInFolder').mockResolvedValue(undefined);
    const second = files[1]!;
    const stored = { path: second.relativePath, bytes: second.bytes, sha256: second.sha256 };
    const release = registerMediaNodeOperation('image', true);
    try {
      await refreshNativeMediaNodeRecovery(context, 'image', operationId);
      await expect(resumeNativeMediaFromNode('image', operationId)).rejects.toThrow('正在处理');
      await expect(reviewNativeMediaFromNode('image', operationId)).rejects.toThrow('正在处理');
      const localResult = { ...second };
      Reflect.deleteProperty(localResult, 'bytes');
      const incomplete = { ...receipt, apimartImageBatch: undefined, localResult };
      inspect.mockResolvedValueOnce(incomplete).mockResolvedValueOnce(incomplete);
      expect(await listNativeMediaNodeImages('image', operationId)).toEqual([]);
      await expect(revealNativeMediaNodeImage('image', operationId, { ordinal: 0, sha256: second.sha256 })).rejects.toThrow('原图已变化或不可用');
      expect(tauriCore.invoke).not.toHaveBeenCalledWith('inspect_project_archive_assets', expect.anything());

      vi.mocked(tauriCore.invoke).mockResolvedValueOnce([]).mockResolvedValueOnce([stored]);
      const images = await listNativeMediaNodeImages('image', operationId);
      expect(images).toEqual([{ ordinal: 1, sha256: second.sha256 }]);
      expect(reveal).not.toHaveBeenCalled();

      vi.mocked(tauriCore.invoke).mockResolvedValueOnce([{ ...stored, sha256: '0'.repeat(64) }]);
      await expect(revealNativeMediaNodeImage('image', operationId, images[0]!)).rejects.toThrow('摘要已变化');
      expect(reveal).not.toHaveBeenCalled();

      vi.mocked(tauriCore.invoke).mockResolvedValueOnce([stored]);
      await revealNativeMediaNodeImage('image', operationId, images[0]!);
      expect(reveal).toHaveBeenCalledExactlyOnceWith('/fixture/' + second.relativePath);

      const controller = new AbortController();
      asset.mockImplementationOnce(async (path) => {
        controller.abort();
        return `asset://localhost/${encodeURIComponent(path)}`;
      });
      vi.mocked(tauriCore.invoke).mockResolvedValueOnce([stored]);
      await expect(revealNativeMediaNodeImage('image', operationId, images[0]!, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(reveal).toHaveBeenCalledOnce();

      vi.mocked(tauriCore.invoke).mockResolvedValueOnce([stored]);
      inspect.mockResolvedValueOnce(receipt).mockResolvedValueOnce(undefined);
      await expect(revealNativeMediaNodeImage('image', operationId, images[0]!)).rejects.toThrow();
      useAppStore.setState({ projectExecutionContext: { ...context, runtimeEpoch: 'other-run' } });
      await expect(revealNativeMediaNodeImage('image', operationId, images[0]!)).rejects.toThrow();
      expect(reveal).toHaveBeenCalledOnce();
      expect(receipt.status).toBe('submitted');
    } finally {
      clearNativeMediaNodeRecovery(context, 'image', operationId);
      useAppStore.setState({ projectExecutionContext: null });
      release();
      inspect.mockRestore(); readTarget.mockRestore(); desktop.mockRestore(); directory.mockRestore(); asset.mockRestore(); reveal.mockRestore();
    }
  });
});

describe('independent editor transition recovery', () => {
  it('keeps submitted and confirmed-failed transition identities so old window events cannot become new generation requests', async () => {
    const unbind = bindMediaTaskContext('terminal-editor-tracking', { projectId: 'project-1',
      editorTransition: { requestId: 'failed-original-request', anchorNodeId: 'anchor' } });
    const receipt = savePendingTask({ nodeId: 'terminal-editor-tracking', projectId: 'project-1', nodeType: 'ai-video',
      provider: 'volcengine', taskType: 'volcengine', taskId: 'original-failed-remote-task', submitted: true });
    unbind();
    removePendingTask(receipt.nodeId, receipt.taskId, receipt.attemptId);
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject(receipt);
    removeFailedMediaTask(receipt);
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ ...receipt, terminalFailure: true });
    await resumePendingTasks('project-1');
    await expect(readVideoEditorTransitionTaskResult(receipt)).rejects.toThrow('服务商已明确拒绝');
    expect(getPendingTasksForProject('project-1')[0].attemptId).toBe(receipt.attemptId);
    expect(useAppStore.getState().nodes).toEqual([]);
  });

  it('keeps a missing-anchor transition receipt across startup scanning and sanitizes its local reference', async () => {
    const unbind = bindMediaTaskContext('editor-tracking', { projectId: 'project-1',
      editorTransition: { requestId: 'original-request', anchorNodeId: 'removed-anchor', fileName: 'C:\\private\\result.mp4' } });
    const receipt = savePendingTask({ nodeId: 'editor-tracking', projectId: 'project-1', nodeType: 'ai-video',
      provider: 'general', providerConfigId: 'original', taskType: 'custom-protocol', taskId: 'paid-remote-task', submitted: true,
      resultUrls: ['https://cdn.example/paid-result.mp4'], mediaRecoveryState: 'delivery_pending' });
    unbind();
    await resumePendingTasks('project-1');
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ ...receipt,
      mediaContext: { editorTransition: { requestId: 'original-request', anchorNodeId: 'removed-anchor' } } });
    expect(JSON.stringify(getPendingTasksForProject('project-1'))).not.toContain('private');
    expect(useAppStore.getState().nodes).toEqual([]);
    completeMediaNodeTask(receipt);
    expect(getMediaTaskSnapshot()[0].mediaContext?.editorTransition).toMatchObject({ delivered: true });
    // 已主动取回仍保留入口身份：Store 自动保存前崩溃后可再次显式取回。
    expect(getPendingTasksForProject('project-1')[0].taskId).toBe(receipt.taskId);
  });

  it('refreshes an expired URL using the saved remote protocol without writing a canvas, message, or new generation request', async () => {
    useAppStore.setState((state) => ({ config: { ...state.config, providers: { ...state.config.providers,
      original: { name: '测试连接', apiKey: 'fixture-key', baseUrl: 'https://gateway.example' } } } }));
    const unbind = bindMediaTaskContext('editor-readonly', { projectId: 'project-1',
      editorTransition: { requestId: 'original-request', anchorNodeId: 'anchor' } });
    const receipt = savePendingTask({ nodeId: 'editor-readonly', projectId: 'project-1', nodeType: 'ai-video',
      provider: 'general', providerConfigId: 'original', taskType: 'custom-protocol', taskId: 'paid-task', submitted: true,
      resultUrls: ['https://cdn.example/expired.mp4'], mediaRecoveryState: 'delivery_pending',
      mediaDownloadAccess: { providerConfigId: 'original', origin: 'https://gateway.example', auth: { type: 'bearer' } },
      protocolPoll: { method: 'GET', url: 'https://gateway.example/tasks/paid-task', statusPath: 'status',
        successValues: ['completed'], failureValues: ['failed'], resultUrlPath: 'url', intervalMs: 1 } });
    unbind();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/original.mp4' })));
    vi.stubGlobal('fetch', fetchMock);
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData');
    try {
      await expect(readVideoEditorTransitionTaskResult(receipt)).resolves.toMatchObject({ url: 'https://cdn.example/original.mp4' });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET');
      expect(persist).not.toHaveBeenCalled();
      expect(useAppStore.getState().nodes).toEqual([]);
      expect(useAppStore.getState().messages).toEqual([]);
      expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ ...receipt,
        resultUrls: ['https://cdn.example/original.mp4'], mediaRecoveryState: 'delivery_pending' });
    } finally { persist.mockRestore(); vi.unstubAllGlobals(); }
  });
});

describe('pending task read compatibility and runtime context', () => {
  it('旧任务查询失败不能暂停相同节点上没有尝试 ID 的另一项任务', async () => {
    const { handleResumeError } = await import('../../src/services/ai/polling/providerTaskRecovery');
    const task: PendingTask = { projectId: 'project-1', nodeId: 'reused', taskId: 'new',
      nodeType: 'ai-image', taskType: 'apimart', provider: 'apimart', submitted: true, providerConfigId: 'apimart' };
    const raw = JSON.stringify([task]);
    localStorage.setItem('ai_canvas_pending_tasks', raw);
    await handleResumeError({ ...task, taskId: 'old' }, new Error('旧任务查询中断'));
    expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
    await handleResumeError(task, new Error('当前任务查询中断'));
    expect(getPendingTasksForProject(task.projectId)[0]).toMatchObject({ taskId: 'new', mediaRecoveryState: 'query_paused' });
  });

  it('原节点复用了同一视频任务 ID 时，旧提交的结果不能继续交付', async () => {
    const { isCurrentVideoTask } = await import('../../src/services/ai/polling/pendingTaskLedger');
    const task: PendingTask = { projectId: 'project-1', nodeId: 'reused', taskId: 'same', attemptId: 'new',
      nodeType: 'ai-video', taskType: 'general', provider: 'general', submitted: true };
    useAppStore.setState({ nodes: [{ id: task.nodeId, type: 'ai-video', position: { x: 0, y: 0 },
      data: { type: 'ai-video', label: '视频', status: 'loading' } }] });
    savePendingTask(task);
    expect(isCurrentVideoTask({ ...task, attemptId: 'old' })).toBe(false);
    expect(isCurrentVideoTask({ ...task, attemptId: undefined })).toBe(false);
    expect(isCurrentVideoTask(task)).toBe(true);
  });

  it('projects old identities without normalizing or writing the original paid/unknown queue', () => {
    const raw = JSON.stringify([{ projectId: 'project-1', nodeId: 'old-node', taskId: 'already-submitted',
      nodeType: 'ai-image', taskType: 'apimart', provider: 'apimart', submitted: true,
      apiKey: 'legacy-private-key', resultUrls: ['https://private.example/output'], videoGeneration: { prompt: 'private-prompt' } },
    { projectId: 'project-1', nodeId: 'unknown-node', nodeType: 'ai-video', taskType: 'general',
      provider: 'general', mediaSubmissionUncertain: true }]);
    localStorage.setItem('ai_canvas_pending_tasks', raw);
    const write = vi.spyOn(localStorage, 'setItem');
    try {
      const result = readPendingMediaTaskViews(['project-1']);
      expect(result).toMatchObject({ status: 'ok', tasks: [{ nodeId: 'old-node', taskId: 'already-submitted' },
        { nodeId: 'unknown-node', taskId: '', stage: 'submit_unknown', canResume: false }] });
      expect(JSON.stringify(result)).not.toMatch(/private|apiKey|resultUrls|videoGeneration/);
      expect(write).not.toHaveBeenCalled();
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
    } finally { write.mockRestore(); }
  });

  it.each(['{invalid-json', '{}', '[{"projectId":"project-1","taskType":"future-provider"}]'])('keeps unsupported source %s and reports a read error rather than an empty success', (raw) => {
    localStorage.setItem('ai_canvas_pending_tasks', raw);
    const write = vi.spyOn(localStorage, 'setItem');
    try {
      expect(readPendingMediaTaskViews(['project-1'])).toEqual({ status: 'invalid', errorCode: 'MEDIA_PENDING_SOURCE_INVALID' });
      expect(write).not.toHaveBeenCalled();
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
      expect(() => getPendingTasksForProject('project-1')).toThrow('原待恢复任务源');
      expect(() => savePendingTask({ projectId: 'project-1', nodeId: 'new-node', taskId: 'new-task', nodeType: 'ai-image',
        provider: 'apimart', taskType: 'apimart', submitted: true })).toThrow('原待恢复任务源');
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
    } finally { write.mockRestore(); }
  });

  it.each(['version', 'schemaVersion', 'modelGeneration', 'expectedContext', 'executionContext', 'projectScope'])('does not interpret future execution field %s as a legacy recovery grant', (field) => {
    const raw = JSON.stringify([{ projectId: 'project-1', nodeId: 'future-node', taskId: 'paid-task', nodeType: 'ai-video',
      taskType: 'general', provider: 'general', submitted: true, [field]: 2 }]);
    localStorage.setItem('ai_canvas_pending_tasks', raw);
    expect(readPendingMediaTaskViews(['project-1'])).toEqual({ status: 'invalid', errorCode: 'MEDIA_PENDING_SOURCE_INVALID' });
    expect(() => getPendingTasksForProject('project-1')).toThrow('原待恢复任务源');
    expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
  });

  it.each(['switch', 'epoch'] as const)('invalidates original query/message callbacks on %s without editing their receipt', (change) => {
    const task = { projectId: 'project-1', nodeId: 'lease-node' };
    const raw = '["original-unknown-receipt"]';
    localStorage.setItem('ai_canvas_pending_tasks', raw);
    const signal = registerNodePolling(task.nodeId);
    const lease = registerPendingTaskContextGuard(task, signal);
    try {
      expect(lease.isCurrent()).toBe(true);
      useAppStore.getState().incrementRevision();
      expect(lease.isCurrent()).toBe(true); // 仅消息交付不因同画布编辑改绑；画布写仍有派生revision守卫。
      useAppStore.setState(change === 'switch' ? { currentProjectId: 'other-canvas' }
        : { projects: useAppStore.getState().projects.map((item) => ({ ...item, exchangeEpoch: 1 })) });
      expect(signal.aborted).toBe(true);
      useAppStore.setState({ currentProjectId: 'project-1', projects: [{ id: 'project-1', name: 'project', createdAt: 1, updatedAt: 1 }] });
      expect(lease.isCurrent()).toBe(false);
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
    } finally { lease.complete(); cleanupNodePolling(task.nodeId, signal); }
  });

  it.each(['switch', 'epoch', 'revision'] as const)('keeps an original RunningHub result out of a changed Canvas after %s', async (change) => {
    const runninghub = await import('../../src/services/ai/providers/runninghubWorkflow');
    const execution = await import('../../src/services/workflowExecutionService');
    let release: ((outputs: Awaited<ReturnType<typeof runninghub.queryRunningHubWorkflow>>) => void) | undefined;
    const query = vi.spyOn(runninghub, 'queryRunningHubWorkflow').mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const save = vi.spyOn(runninghub, 'saveRunningHubOutputs');
    const connection = vi.spyOn(execution, 'runningHubConnection').mockReturnValue({ apiKey: 'fixture-key', baseUrl: 'https://runninghub.example' });
    const nodeId = `pending-context-${change}`;
    useAppStore.setState({ nodes: [{ id: nodeId, type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image', label: 'original', status: 'loading' } }] });
    savePendingTask({ projectId: 'project-1', nodeId, taskId: 'original-paid-task', nodeType: 'ai-image', provider: 'runninghubwf',
      taskType: 'runninghub-workflow', submitted: true });
    const raw = localStorage.getItem('ai_canvas_pending_tasks');
    const pending = resumeRunningHubNodeTask(nodeId);
    try {
      await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
      const signal = query.mock.calls[0][4];
      if (change === 'revision') {
        expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'loading', runninghubStage: '恢复查询' });
        useAppStore.getState().updateNodeData(nodeId, { output: 'replacement-result' });
        useAppStore.getState().incrementRevision();
      } else {
        useAppStore.setState({ ...(change === 'switch' ? { currentProjectId: 'another-canvas' }
          : { projects: useAppStore.getState().projects.map((item) => ({ ...item, exchangeEpoch: 1 })) }),
          nodes: [{ id: nodeId, type: 'ai-image', position: { x: 0, y: 0 }, data: { type: 'ai-image', label: 'replacement', output: 'replacement-result' } }] });
      }
      release!([{ url: 'https://private.example/original-paid-output', kind: 'image' }]);
      await pending;
      expect(signal?.aborted).toBe(change !== 'revision');
      expect(save).not.toHaveBeenCalled();
      expect(useAppStore.getState().nodes[0].data.output).toBe('replacement-result');
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
      if (change === 'revision') {
        expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'error', runninghubStage: '查询已停止' });
      }
    } finally {
      release?.([]); await pending;
      query.mockRestore(); save.mockRestore(); connection.mockRestore();
    }
  });

  it.each(['revision', 'attempt'] as const)('does not finish stale RunningHub recovery after history waits through a change to %s', async (change) => {
    const runninghub = await import('../../src/services/ai/providers/runninghubWorkflow');
    const execution = await import('../../src/services/workflowExecutionService');
    const outputs = [{ url: 'https://private.example/original-output', kind: 'image' as const }];
    const query = vi.spyOn(runninghub, 'queryRunningHubWorkflow').mockResolvedValue(outputs);
    const save = vi.spyOn(runninghub, 'saveRunningHubOutputs').mockResolvedValue(outputs);
    const connection = vi.spyOn(execution, 'runningHubConnection').mockReturnValue({ apiKey: 'fixture-key', baseUrl: 'https://runninghub.example' });
    const task = { projectId: 'project-1', nodeId: 'history-wait', taskId: 'original-paid-task', attemptId: 'original-attempt',
      nodeType: 'ai-image', provider: 'runninghubwf', taskType: 'runninghub-workflow', submitted: true } satisfies PendingTask;
    useAppStore.setState({ nodes: [{ id: task.nodeId, type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image', label: 'original' } }] });
    let release: (() => void) | undefined;
    const history = vi.spyOn(useAppStore.getState(), 'recordOutputHistory').mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    savePendingTask(task);
    const pending = resumeRunningHubNodeTask(task.nodeId);
    try {
      await vi.waitFor(() => expect(history).toHaveBeenCalledOnce());
      const state = useAppStore.getState();
      expect(state.nodes[0].data).toMatchObject({ runninghubStage: '保存产物', status: 'success' });
      if (change === 'revision') {
        state.updateNodeData(task.nodeId, { output: 'edited-result' });
        state.incrementRevision();
      } else {
        savePendingTask({ ...task, attemptId: 'next-attempt' });
        state.updateNodeDataTransient(task.nodeId, { runninghubStage: '排队中', status: 'loading' });
      }
      const raw = localStorage.getItem('ai_canvas_pending_tasks');
      release!();
      await pending;
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
      expect(useAppStore.getState().nodes[0].data).toMatchObject(change === 'revision'
        ? { runninghubStage: '保存产物', status: 'success', output: 'edited-result' }
        : { runninghubStage: '排队中', status: 'loading' });
    } finally {
      release?.(); await pending;
      history.mockRestore(); query.mockRestore(); save.mockRestore(); connection.mockRestore();
    }
  });
});

it('逻辑删除只撤销对应运行租约和查询，保留原始付费/unknown队列，不影响另一项目', () => {
  const deletedId = 'deleted-preserve-receipts';
  const otherId = 'retained-polling-project';
  const task: PendingTask = { projectId: deletedId, nodeId: 'deleted-polling-node', nodeType: 'ai-video',
    provider: 'apimart', taskType: 'apimart', taskId: 'already-paid', attemptId: 'attempt-one', submitted: true };
  const raw = JSON.stringify([task, { ...task, nodeId: 'unknown-node', taskId: undefined,
    submitted: false, mediaSubmissionUncertain: true, mediaRecoveryState: 'submit_unknown' }]);
  localStorage.setItem('ai_canvas_pending_tasks', raw);
  const unbind = bindMediaTaskContext(task.nodeId, { projectId: deletedId });
  const unbindOther = bindMediaTaskContext('other-polling-node', { projectId: otherId });
  const operation = registerMediaNodeOperation(task.nodeId, true);
  const otherOperation = registerMediaNodeOperation('other-polling-node', true);
  const signal = registerNodePolling(task.nodeId);
  const otherSignal = registerNodePolling('other-polling-node');
  const read = vi.spyOn(localStorage, 'getItem');
  const write = vi.spyOn(localStorage, 'setItem');
  try {
    stopPollingForDeletedProjects([deletedId]);
    expect(signal.aborted).toBe(true); expect(otherSignal.aborted).toBe(false);
    expect(operation.isCurrent()).toBe(false); expect(otherOperation.isCurrent()).toBe(true);
    const receipt = { projectId: deletedId, nodeId: task.nodeId, taskId: task.taskId, attemptId: task.attemptId };
    pauseMediaTask(receipt); completeMediaNodeTask(receipt); removePendingTask(task.nodeId, task.taskId, task.attemptId);
    expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe(raw);
    expect(() => registerNodePolling(task.nodeId)).toThrow();
  } finally {
    cleanupNodePolling(task.nodeId); cleanupNodePolling('other-polling-node');
    operation(); otherOperation(); unbind(); unbindOther();
    read.mockRestore(); write.mockRestore();
  }
});

it('删除当前画布不会取消另一项目同名nodeId的轮询', () => {
  const projectId = 'deleted-colliding-node-project';
  const nodeId = 'same-id-across-projects';
  useAppStore.setState({ currentProjectId: projectId,
    nodes: [{ id: nodeId, type: 'ai-video', position: { x: 0, y: 0 }, data: { type: 'ai-video', label: '同名节点' } }] });
  const unbind = bindMediaTaskContext(nodeId, { projectId: 'retained-colliding-node-project' });
  const signal = registerNodePolling(nodeId);
  const operation = registerMediaNodeOperation(nodeId, true);
  try {
    stopPollingForDeletedProjects([projectId]);
    expect(signal.aborted).toBe(false); expect(operation.isCurrent()).toBe(true);
  } finally { cleanupNodePolling(nodeId); operation(); unbind(); }
});

describe('media task display snapshot', () => {
  const storageKey = 'ai_canvas_pending_tasks';
  const task: PendingTask = { projectId: 'project-1', nodeId: 'display-node', nodeType: 'ai-image',
    provider: 'apimart', taskType: 'apimart', taskId: 'display-task', attemptId: 'display-attempt', submitted: true,
    mediaContext: { projectId: 'project-1', conversationId: 'conversation-1', messageId: 'display-message' } };

  it('coalesces initialization, migrates once and keeps pure frozen snapshots free of execution material', async () => {
    localStorage.setItem(storageKey, JSON.stringify([{ ...task, apiKey: 'legacy-private-key',
      resultUrls: ['https://cdn.example/private-output.png'], protocolPoll: { url: 'https://private-query.example' },
      expectedImageOutputs: 2, imageOutputNodeIds: ['original-node'], mediaContext: { ...task.mediaContext,
        parameters: { prompt: 'private-prompt', seed: 7 } } }]));
    const read = vi.spyOn(localStorage, 'getItem');
    const write = vi.spyOn(localStorage, 'setItem');
    const before = getMediaTaskSnapshot();
    expect(getMediaTaskSnapshot()).toBe(before);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    const initialization = initializeMediaTaskSnapshot();
    const unsubscribe = subscribeMediaTasks(vi.fn());
    try {
      expect(initializeMediaTaskSnapshot()).toBe(initialization);
      await initialization;
      expect(read).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledOnce();
      const snapshot = getMediaTaskSnapshot();
      expect(snapshot[0]).toMatchObject({ projectId: task.projectId, nodeId: task.nodeId,
        taskId: task.taskId, attemptId: task.attemptId, mediaContext: { conversationId: 'conversation-1', messageId: 'display-message' } });
      expect(hasPendingMessageMediaTask('project-1', 'conversation-1', 'display-message')).toBe(true);
      expect(hasPendingMessageMediaTask('other-project', 'conversation-1', 'display-message')).toBe(false);
      expect(JSON.stringify(snapshot)).not.toMatch(/private|protocolPoll|mediaDownloadAccess|parameters|apiKey|resultUrls/);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot[0])).toBe(true);
      expect(Object.isFrozen(snapshot[0].mediaContext)).toBe(true);
      expect(snapshot[0].imageOutputNodeIds).toEqual(['original-node']);
      expect(Object.isFrozen(snapshot[0].imageOutputNodeIds)).toBe(true);
      read.mockClear(); write.mockClear();
      expect(getMediaTaskSnapshot()).toBe(snapshot);
      expect(getMediaTaskSnapshot()[0]).toBe(snapshot[0]);
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it.each([undefined, ''])('keeps the legacy wildcard conversation identity %j', (conversationId) => {
    savePendingTask({ ...task, mediaContext: { ...task.mediaContext!, conversationId } });
    expect(hasPendingMessageMediaTask('project-1', 'conversation-1', 'display-message')).toBe(true);
    expect(hasPendingMessageMediaTask('project-1', 'other-conversation', 'display-message')).toBe(true);
    expect(hasPendingMessageMediaTask('project-1', 'conversation-1', 'other-message')).toBe(false);
  });

  it('preserves task reference for unrelated saves and updates the uncertain/paused display identity', () => {
    const receipt = savePendingTask(task);
    const snapshot = getMediaTaskSnapshot();
    updatePendingTask(task.nodeId, { resultUrls: ['https://cdn.example/refreshed.png'] }, receipt.taskId, receipt.attemptId);
    expect(getMediaTaskSnapshot()).toBe(snapshot);
    updatePendingTask(task.nodeId, { submitted: false, mediaSubmissionUncertain: true,
      mediaRecoveryState: 'submit_unknown' }, receipt.taskId, receipt.attemptId);
    expect(getMediaTaskSnapshot()[0]).toMatchObject({ ...receipt, submitted: false,
      mediaSubmissionUncertain: true, mediaRecoveryState: 'submit_unknown', historyDownloadPending: false });
    updatePendingTask(task.nodeId, { submitted: true, mediaSubmissionUncertain: false,
      mediaRecoveryState: 'query_paused' }, receipt.taskId, receipt.attemptId);
    expect(getMediaTaskSnapshot()[0]).toMatchObject({ ...receipt, submitted: true, mediaRecoveryState: 'query_paused' });
  });

  it.each<Partial<PendingTask>>([
    {}, { terminalFailure: true }, { mediaSubmissionUncertain: true }, { runninghubSubmissionUncertain: true },
    { runninghubRecoveryState: 'cancel_pending' }, { comfyRecoveryState: 'cancel_pending' },
  ])('uses the existing history eligibility guard for %j', (patch) => {
    savePendingTask({ ...task, mediaRecoveryState: 'delivery_pending', ...patch });
    expect(getMediaTaskSnapshot()[0].historyDownloadPending).toBe(Object.keys(patch).length === 0);
  });

  it('refreshes across storage events and a later subscription after clear without making getters read storage', async () => {
    const events = new EventTarget();
    vi.stubGlobal('window', events);
    const detach = vi.spyOn(events, 'removeEventListener');
    savePendingTask(task);
    const unsubscribe = subscribeMediaTasks(vi.fn());
    await initializeMediaTaskSnapshot();
    localStorage.clear();
    events.dispatchEvent(Object.assign(new Event('storage'), { key: null, storageArea: localStorage }));
    await initializeMediaTaskSnapshot();
    expect(getMediaTaskSnapshot()).toEqual([]);
    expect(hasPendingMessageMediaTask('project-1', 'conversation-1', 'display-message')).toBe(false);
    unsubscribe();
    expect(detach).toHaveBeenCalledWith('storage', expect.any(Function));
    localStorage.setItem(storageKey, JSON.stringify([{ ...task, attemptId: 'second-attempt' }]));
    const read = vi.spyOn(localStorage, 'getItem');
    expect(getMediaTaskSnapshot()).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    const stop = subscribeMediaTasks(vi.fn());
    try {
      await initializeMediaTaskSnapshot();
      expect(getMediaTaskSnapshot()[0].attemptId).toBe('second-attempt');
      expect(read).toHaveBeenCalledOnce();
    } finally { stop(); }
  });

  it('keeps execution reads authoritative without notifying subscribers inside a display read', async () => {
    savePendingTask(task);
    const notify = vi.fn();
    const unsubscribe = subscribeMediaTasks(notify);
    try {
      await initializeMediaTaskSnapshot();
      notify.mockClear();
      const previous = getMediaTaskSnapshot()[0];
      localStorage.setItem(storageKey, JSON.stringify([{ ...task, attemptId: 'new-authoritative-attempt' }]));
      expect(getMediaTaskSnapshot()[0]).toBe(previous);
      expect(getPendingTasksForProject(task.projectId)[0].attemptId).toBe('new-authoritative-attempt');
      expect(getMediaTaskSnapshot()[0].attemptId).toBe('new-authoritative-attempt');
      expect(notify).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it('reuses snapshot state across HMR and initializes it on an older runtime without losing listeners', () => {
    const hotData = {};
    const old = createOrReusePollManagerRuntime(hotData);
    const snapshot = old.mediaTaskSnapshot;
    const listener = vi.fn();
    old.mediaTaskListeners.add(listener);
    expect(createOrReusePollManagerRuntime(hotData).mediaTaskSnapshot).toBe(snapshot);
    Reflect.deleteProperty(old, 'mediaTaskSnapshot');
    const refreshed = createOrReusePollManagerRuntime(hotData);
    expect(refreshed).toBe(old);
    expect(refreshed.mediaTaskSnapshot.tasks).toEqual([]);
    expect(refreshed.mediaTaskListeners.has(listener)).toBe(true);
  });
});

describe('polling runtime hot reload identity', () => {
  registerRuntimeIdentityTests();
});

describe('pending generation task recovery', () => {
  registerGenerationDeliveryTests();

  function pausedVideo() {
    useAppStore.setState((state) => ({
      config: { ...state.config, providers: { ...state.config.providers,
        'slow-provider': { name: 'Slow provider', apiKey: 'current-key', baseUrl: 'https://gateway.example/v1' } } },
      nodes: [{ id: 'slow-node', type: 'ai-video', position: { x: 0, y: 0 },
        data: { type: 'ai-video', label: 'Slow video', prompt: 'original prompt', model: 'original-model',
          provider: 'general', status: 'loading' } satisfies BaseNodeData }],
    }));
    const task: PendingTask = { nodeId: 'slow-node', projectId: 'project-1', nodeType: 'ai-video',
      provider: 'general', providerConfigId: 'slow-provider', taskId: 'remote-video', taskType: 'custom-protocol', submitted: true,
      protocolPoll: { method: 'GET', url: 'https://gateway.example/v1/videos/remote-video', intervalMs: 1,
        statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], resultUrlPath: 'url', maxAttempts: 1 } };
    savePendingTask(task);
    pauseVideoNodeTaskOnTimeout(task.nodeId, new PollTimeoutError(), task.taskId);
    return task;
  }

  it('keeps an existing controller when a stopped caller tries to register another query', () => {
    const original = registerNodePolling('registered-query');
    const controller = new AbortController();
    controller.abort();
    expect(() => registerNodePolling('registered-query', controller.signal)).toThrow();
    expect(original.aborted).toBe(false);
    expect(cleanupNodePolling('registered-query', original)).toBe(true);

    const active = new AbortController();
    const combined = registerNodePolling('registered-query', active.signal);
    active.abort();
    expect(combined.aborted).toBe(true);
    expect(cleanupNodePolling('registered-query', combined)).toBe(true);
  });

  it.each(['before-call', 'before-registration'] as const)('does not query when stopped %s', async (timing) => {
    const task = pausedVideo();
    const receipt = getMediaTaskReceipt(task.nodeId);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    if (timing === 'before-call') controller.abort();
    const pending = resumeMediaNodeTask(task.nodeId, controller.signal);
    if (timing === 'before-registration') controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getMediaTaskReceipt(task.nodeId)).toEqual(receipt);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', videoTaskState: 'paused' });
  });

  it('stops a query and ignores a late response while allowing the original task to be resumed again', async () => {
    const task = pausedVideo();
    const receipt = getMediaTaskReceipt(task.nodeId);
    const controller = new AbortController();
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn((_source: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({
      mediaUrl: 'asset://video.mp4', sourceUrl: 'https://cdn.example/video.mp4' });
    const pending = resumeMediaNodeTask(task.nodeId, controller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/late.mp4' })));
    expect(persist).not.toHaveBeenCalled();
    expect(getMediaTaskReceipt(task.nodeId)).toEqual(receipt);
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBeUndefined();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/video.mp4' })));
    await resumeMediaNodeTask(task.nodeId);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('asset://video.mp4');
    expect(getPendingTasksForProject('project-1')).toEqual([]);
  });

  it.each([1, 2])('does not publish a late save for a stopped recovery with %i output(s)', async (count) => {
    const task = pausedVideo();
    if (count > 1) {
      const source = useAppStore.getState().nodes[0];
      useAppStore.setState({ nodes: [
        { ...source, type: 'ai-image', data: { ...source.data, type: 'ai-image', batchGroupId: 'recovery-batch' } },
        { id: 'batch-sibling', type: 'ai-image', position: { x: 300, y: 0 },
          data: { type: 'ai-image', label: 'Sibling', status: 'loading', batchGroupId: 'recovery-batch' } },
      ] });
      savePendingTask({ ...task, nodeType: 'ai-image', batchCount: count, mediaRecoveryState: 'query_paused' });
    }
    const receipt = getMediaTaskReceipt(task.nodeId);
    const urls = Array.from({ length: count }, (_, index) => `https://cdn.example/result-${index}.png`);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'completed', url: urls }))));
    const finish: Array<() => void> = [];
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockImplementation((url) => new Promise((resolve) => {
      finish.push(() => resolve({ mediaUrl: 'asset://late-result', sourceUrl: url }));
    }));
    const history = vi.spyOn(useAppStore.getState(), 'recordOutputHistory');
    const controller = new AbortController();
    const pending = resumeMediaNodeTask(task.nodeId, controller.signal);
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(count));
    controller.abort();
    expect(getPendingTasksForProject('project-1')[0].mediaRecoveryState).toBe('delivery_pending');
    finish.forEach((resolve) => resolve());
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(getMediaTaskReceipt(task.nodeId)).toEqual(receipt);
    expect(useAppStore.getState().nodes).toHaveLength(count);
    expect(useAppStore.getState().nodes.every((node) => !node.data.imageUrl && !node.data.videoUrl)).toBe(true);
    expect(history).not.toHaveBeenCalled();
  });

  it.each(['apimart-flow-music', 'dreamina'] as const)('does not let a cancelled %s save alter or unregister a newer query', async (taskType) => {
    const original = pausedVideo();
    const nodeType = taskType === 'dreamina' ? 'ai-image' : 'ai-audio';
    useAppStore.setState((state) => ({ nodes: state.nodes.map((node) => ({
      ...node, type: nodeType, data: { ...node.data, type: nodeType },
    })) }));
    const receipt = savePendingTask({ ...original, nodeType, taskType, audioTaskStage: 'music',
      mediaRecoveryState: 'query_paused' });
    const url = 'https://cdn.example/original-result';
    if (taskType === 'dreamina') {
      vi.mocked(tauriCore.invoke).mockResolvedValue({ status: 'success', failReason: '', outputs: [{ url, localPath: '' }] });
    } else {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
        status: 'completed', result: { music: [{ audio_url: url }] },
      }))));
    }
    let finish!: () => void;
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ mediaUrl: 'asset://old-result', sourceUrl: url });
    }));
    const controller = new AbortController();
    const pending = resumeMediaNodeTask(original.nodeId, controller.signal);
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    controller.abort();
    const replacement = registerNodePolling(original.nodeId);
    useAppStore.getState().updateNodeDataTransient(original.nodeId, { status: 'loading', mediaTaskState: undefined });
    finish();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(useAppStore.getState().nodes[0].data.status).toBe('loading');
    expect(getMediaTaskReceipt(original.nodeId)).toEqual(receipt);
    expect(replacement.aborted).toBe(false);
    expect(cleanupNodePolling(original.nodeId, replacement)).toBe(true);
  });

  it('only stops the joining caller while an existing recovery continues with its own signal', async () => {
    const task = pausedVideo();
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn((_source: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({
      mediaUrl: 'asset://video.mp4', sourceUrl: 'https://cdn.example/video.mp4' });
    const original = resumeMediaNodeTask(task.nodeId);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const controller = new AbortController();
    const joining = resumeMediaNodeTask(task.nodeId, controller.signal);
    controller.abort();
    await expect(joining).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(getPendingTasksForProject('project-1')).toHaveLength(1);
    finish(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/video.mp4' })));
    await original;
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(useAppStore.getState().nodes[0].data.videoUrl).toBe('asset://video.mp4');
    expect(getPendingTasksForProject('project-1')).toEqual([]);
  });

  it.each(['inline-result', 'download'] as const)('retains the original task when a resumed %s has the wrong media MIME', async (kind) => {
    const task = pausedVideo();
    const receipt = getMediaTaskReceipt(task.nodeId)!;
    if (kind === 'download') updatePendingTask(task.nodeId, { protocolPoll: { ...task.protocolPoll!,
      resultMimeType: 'video/mp4', resultDownload: { url: 'https://gateway.example/v1/videos/remote-video/content' },
    } }, task.taskId, receipt.attemptId);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ status: 'completed',
      url: 'data:audio/wav;base64,UklGRg==',
    }), { headers: { 'Content-Type': 'application/json' } }));
    if (kind === 'download') fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'download unavailable' }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData');
    const history = vi.spyOn(useAppStore.getState(), 'recordOutputHistory');
    await resumeMediaNodeTask(task.nodeId);
    expect(getMediaTaskReceipt(task.nodeId)).toEqual(receipt);
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ taskId: task.taskId,
      attemptId: receipt.attemptId, mediaRecoveryState: 'query_paused' });
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', videoTaskState: 'paused' });
    expect(persist).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(kind === 'download' ? 2 : 1);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('视频中断后无需点击，退避只读原任务，成功只保存并回填一次', async () => {
    vi.useFakeTimers();
    try {
      const task = pausedVideo();
      const nonce = process.env.AUTO_VIDEO_NONCE ?? crypto.randomUUID();
      const url = `https://cdn.example/${nonce}.mp4`;
      const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({
        mediaUrl: `asset://${nonce}.mp4`, sourceUrl: url });
      const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ status: 'queued' })))
        .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'completed', url })));
      vi.stubGlobal('fetch', fetchMock);
      await resumePendingTasks('project-1');
      await resumePendingTasks('project-1');
      await vi.advanceTimersByTimeAsync(4999);
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(14999);
      expect(fetchMock).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock.mock.calls.map(([endpoint, init]) => [endpoint, init.method])).toEqual([
        [task.protocolPoll!.url, 'GET'], [task.protocolPoll!.url, 'GET'],
      ]);
      expect(persist).toHaveBeenCalledOnce();
      const data = useAppStore.getState().nodes[0].data;
      expect(data).toMatchObject({ status: 'success', videoUrl: `asset://${nonce}.mp4` });
      expect(getPendingTasksForProject('project-1')).toEqual([]);
      if (process.env.AUTO_VIDEO_NONCE) console.info('AUTO_VIDEO', data.videoUrl, fetchMock.mock.calls.map(([, init]) => init.method));
    } finally { vi.useRealTimers(); }
  });

  it('自动续查收到明确失败后显示生成失败，停止查询并移除按钮', async () => {
    vi.useFakeTimers();
    try {
      pausedVideo();
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'failed', error: 'private-url' })));
      vi.stubGlobal('fetch', fetchMock);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'error', error: expect.stringContaining('生成失败') });
      expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBeUndefined();
      expect(getPendingTasksForProject('project-1')).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['cancel', 'switch', 'edit', 'replace', 'auth'])('中转视频自动等待遇到 %s 不再查询原任务', async (kind) => {
    vi.useFakeTimers();
    try {
      const task = pausedVideo();
      const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
      vi.stubGlobal('fetch', fetchMock);
      expect(isVideoAutoResuming(task.projectId, task.nodeId)).toBe(true);
      if (kind === 'cancel') {
        cancelNodePolling(task.nodeId, true);
        await resumePendingTasks(task.projectId);
      } else if (kind === 'switch') useAppStore.setState({ currentProjectId: 'another-project' });
      else if (kind === 'edit') useAppStore.getState().updateNodeDataTransient(task.nodeId, { prompt: 'changed' });
      else if (kind === 'replace') savePendingTask({ ...task, taskId: 'other-task' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchMock).toHaveBeenCalledTimes(kind === 'auth' ? 1 : 0);
      expect(isVideoAutoResuming(task.projectId, task.nodeId)).toBe(false);
      expect(useAppStore.getState().nodes[0].data.status).not.toBe('error');
    } finally { vi.useRealTimers(); }
  });

  it('后台退避限时两小时，重复排程和等待中的查询不重叠，到期保留人工入口', async () => {
    vi.useFakeTimers();
    try {
      const { projectId, nodeId } = pausedVideo();
      const start = performance.now();
      const calls: number[] = [];
      const resume = vi.fn(async (signal: AbortSignal) => {
        calls.push(performance.now() - start);
        if (calls.length === 5) {
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        }
        return 'busy' as const;
      });
      const params = { nodeId, projectId, identity: 'original', resume };
      scheduleVideoAutoResume(params);
      scheduleVideoAutoResume(params);
      await vi.advanceTimersByTimeAsync(7_199_999);
      expect(calls).toEqual([5000, 20000, 50000, 110000, 170000]);
      expect(isVideoAutoResuming(projectId, nodeId)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(resume.mock.calls[4][0].aborted).toBe(true);
      expect(isVideoAutoResuming(projectId, nodeId)).toBe(false);
      expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('paused');
      expect(getPendingTasksForProject(projectId)[0].taskId).toBe('remote-video');
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['任务恢复失败：连接尚未填写 API Key', 'missing_key'],
    ['任务恢复失败：调用协议或连接配置已不存在', 'connection_changed'],
    ['万象查询响应与原任务 ID 不一致，任务已保留', 'task_mismatch'],
    ['工作流返回未知任务状态，任务已保留', 'unknown_status'],
    ['https://private.invalid/?token=not-for-ui', 'query_incomplete'],
  ])('旧视频人工诊断保留 %s 的分类，不保存原文', (message, kind) => {
    const task = pausedVideo();
    const receipt = getMediaTaskReceipt(task.nodeId)!;
    pauseMediaTask(receipt, new Error(message));
    expect(getPendingTasksForProject(task.projectId)[0].mediaFailureDiagnostic).toEqual({ kind });
    expect(getMediaTaskSnapshot()[0].mediaFailureDiagnostic).toEqual({ kind });
    expect(localStorage.getItem('ai_canvas_pending_tasks')).not.toContain(message);
    expect(JSON.stringify(getMediaTaskSnapshot())).not.toContain(message);
  });

  it('旧视频人工诊断按保存阶段归类无下载前缀的 HTTP 错误，到期不覆盖已知原因', async () => {
    vi.useFakeTimers();
    try {
      const task = pausedVideo();
      const release = registerMediaNodeOperation(task.nodeId);
      try {
        await vi.advanceTimersByTimeAsync(7_199_999);
        pauseMediaTask(getMediaTaskReceipt(task.nodeId)!, new HttpResponseError(403, 'private-url'), 'delivery_pending');
        await vi.advanceTimersByTimeAsync(1);
      } finally { release(); }
      const diagnostic = { kind: 'persistence', failureKind: 'http', httpStatus: 403 };
      expect(getMediaTaskSnapshot()[0].mediaFailureDiagnostic).toEqual(diagnostic);
      expect(getPendingTasksForProject(task.projectId)[0].mediaFailureDiagnostic).toEqual(diagnostic);
      expect(useAppStore.getState().nodes[0].data.mediaTaskState).toBe('delivery_pending');
    } finally { vi.useRealTimers(); }
  });

  it('旧视频人工诊断只投影当前轮次到期，手动查询后改为新的错误原因', async () => {
    vi.useFakeTimers();
    try {
      const task = pausedVideo();
      const request = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
      vi.stubGlobal('fetch', request);
      const release = registerMediaNodeOperation(task.nodeId);
      try {
        await vi.advanceTimersByTimeAsync(7_200_000);
      } finally { release(); }
      expect(request).not.toHaveBeenCalled();
      expect(getPendingTasksForProject(task.projectId)[0].mediaFailureDiagnostic).toEqual({ kind: 'auto_expired' });
      expect(getMediaTaskSnapshot()[0].mediaFailureDiagnostic).toEqual({ kind: 'auto_expired' });
      expect(localStorage.getItem('ai_canvas_pending_tasks')).not.toContain('auto_expired');
      await resumeVideoNodeTask(task.nodeId);
      expect(request).toHaveBeenCalledOnce();
      expect(getMediaTaskSnapshot()[0].mediaFailureDiagnostic).toEqual({ kind: 'http', httpStatus: 401 });
    } finally { vi.useRealTimers(); }
  });

  it.each(['credential_changed', 'connection_changed', 'canvas_changed'])('自动等待的人工诊断按原回执说明 %s', (kind) => {
    const task = pausedVideo();
    const { config } = useAppStore.getState();
    if (kind === 'canvas_changed') useAppStore.getState().updateNodeDataTransient(task.nodeId, { prompt: 'changed' });
    else useAppStore.setState({ config: { ...config, providers: { ...config.providers, 'slow-provider': {
      ...config.providers['slow-provider'], ...(kind === 'credential_changed'
        ? { apiKey: 'secret-new-key' } : { baseUrl: 'https://private.invalid' }) } } } });
    expect(isVideoAutoResuming(task.projectId, task.nodeId)).toBe(false);
    expect(getPendingTasksForProject(task.projectId)[0].mediaFailureDiagnostic).toEqual({ kind });
    expect(JSON.stringify(getMediaTaskSnapshot())).not.toMatch(/secret-new-key|private\.invalid/);
    savePendingTask({ ...task, taskId: 'new-id' });
    expect(getMediaTaskSnapshot()[0].mediaFailureDiagnostic).toBeUndefined();
  });

  it('keeps a paused task through project reload without querying or recording an error', async () => {
    pausedVideo();
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    await resumePendingTasks('project-1');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ taskId: 'remote-video', videoRecoveryState: 'paused' });
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', videoTaskState: 'paused', error: undefined });
  });

  it('queries an existing task once for repeated retry clicks and saves its result locally', async () => {
    pausedVideo();
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({
      mediaUrl: 'asset://video.mp4', sourceUrl: 'https://cdn.example/video.mp4' });
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const first = resumeVideoNodeTask('slow-node');
    const duplicate = resumeVideoNodeTask('slow-node');
    expect(duplicate).toBe(first);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    finish(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/video.mp4' })));
    await first;
    expect(fetchMock).toHaveBeenCalledWith('https://gateway.example/v1/videos/remote-video',
      expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer current-key' } }));
    expect(persist).toHaveBeenCalledOnce();
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'success', videoUrl: 'asset://video.mp4', videoTaskState: undefined });
    expect(getPendingTasksForProject('project-1')).toEqual([]);
  });

  it('returns to paused when retry times out and also retains completed tasks whose local save fails', async () => {
    pausedVideo();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'queued' })));
    vi.stubGlobal('fetch', fetchMock);
    await resumeVideoNodeTask('slow-node');
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', videoTaskState: 'paused', error: undefined });
    expect(getPendingTasksForProject('project-1')).toHaveLength(1);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/video.mp4' })));
    vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockRejectedValue(new Error('disk unavailable'));
    await resumeVideoNodeTask('slow-node');
    expect(getPendingTasksForProject('project-1')[0].taskId).toBe('remote-video');
    expect(useAppStore.getState().nodes[0].data.videoTaskState).toBe('paused');
  });

  it('shows actual remote failure even if its message mentions a timeout', async () => {
    const task = pausedVideo();
    expect(pauseVideoNodeTaskOnTimeout(task.nodeId, new PollTaskFailedError('upstream timeout'), task.taskId)).toBeUndefined();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'failed' }))));
    await expect(resumeVideoNodeTask(task.nodeId)).rejects.toBeInstanceOf(PollTaskFailedError);
    expect(useAppStore.getState().nodes[0].data.status).toBe('error');
    expect(getPendingTasksForProject('project-1')).toEqual([]);
  });

  it('moves an old task to a recovery node with original inputs before a fresh generation', async () => {
    pausedVideo();
    useAppStore.getState().updateNodeDataTransient('slow-node', { prompt: 'new prompt', model: 'new-model', videoUrl: 'new-video.mp4' });
    prepareVideoNodeGeneration('slow-node');
    const state = useAppStore.getState();
    const recovery = state.nodes.find((node) => node.id !== 'slow-node')!;
    expect(recovery.data).toMatchObject({ prompt: 'original prompt', model: 'original-model', videoTaskState: 'paused' });
    expect(recovery.data.videoUrl).toBeUndefined();
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ nodeId: recovery.id, taskId: 'remote-video' });
    vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({ mediaUrl: 'old-video.mp4', sourceUrl: 'old-video.mp4' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/old-video.mp4' }))));
    await resumeVideoNodeTask(recovery.id);
    expect(useAppStore.getState().nodes.find((node) => node.id === 'slow-node')?.data.videoUrl).toBe('new-video.mp4');
    expect(useAppStore.getState().nodes.find((node) => node.id === recovery.id)?.data.videoUrl).toBe('old-video.mp4');
    expect(JSON.stringify(getPendingTasksForProject('project-1'))).not.toContain('current-key');
  });

  it('does not write a query result into a different project after switching', async () => {
    pausedVideo();
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData');
    vi.stubGlobal('fetch', fetchMock);
    const pending = resumeVideoNodeTask('slow-node');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    useAppStore.setState({ currentProjectId: 'project-2', nodes: [] });
    finish(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/old-video.mp4' })));
    await pending;
    expect(persist).not.toHaveBeenCalled();
    expect(getPendingTasksForProject('project-1')).toHaveLength(1);
  });

  it('keeps the original task association when creating its recovery node fails', () => {
    pausedVideo();
    vi.spyOn(useAppStore.getState(), 'addNodesTransient').mockImplementationOnce(() => {
      throw new Error('canvas write unavailable');
    });
    expect(() => prepareVideoNodeGeneration('slow-node')).toThrow('canvas write unavailable');
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ nodeId: 'slow-node', taskId: 'remote-video', videoRecoveryState: 'paused' });
    expect(useAppStore.getState().nodes).toHaveLength(1);
    expect(useAppStore.getState().nodes[0].data.videoTaskState).toBe('paused');
  });

  it('does not convert submission timeouts without a task ID into resumable polling', () => {
    const task = pausedVideo();
    expect(pauseVideoNodeTaskOnTimeout(task.nodeId, new PollTimeoutError())).toBeUndefined();
    expect(pauseVideoNodeTaskOnTimeout(task.nodeId, new PollTimeoutError(), 'newer-task')).toBeUndefined();
  });

  it('resumes binary result downloads without submitting another generation', async () => {
    const persistMedia = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({
      mediaUrl: 'asset://recovered-video.mp4', sourceUrl: 'asset://recovered-video.mp4',
    });
    useAppStore.setState((state) => ({
      config: { ...state.config, providers: { ...state.config.providers,
        'custom-video': { name: 'Video', apiKey: 'current-provider-key',
          baseUrl: 'https://gateway.example/v1', catalogId: 'custom-openai' },
      } },
      nodes: [{ id: 'download-node', type: 'ai-video', position: { x: 0, y: 0 },
        data: { label: 'Video', type: 'ai-video', status: 'loading', prompt: 'test' } satisfies BaseNodeData }],
    }));
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ status: 'completed' }), {
      headers: { 'Content-Type': 'application/json' },
    })).mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Type': 'video/mp4' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    savePendingTask({
      nodeId: 'download-node', projectId: 'project-1', nodeType: 'ai-video', provider: 'general',
      providerConfigId: 'custom-video', taskId: 'video-1', taskType: 'custom-protocol', submitted: true,
      protocolPoll: {
        method: 'GET', url: 'https://gateway.example/v1/videos/video-1',
        statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], intervalMs: 3000,
        resultDownload: { url: 'https://gateway.example/v1/videos/video-1/content', headers: { Accept: 'video/mp4' } },
        resultMimeType: 'video/mp4',
      },
    });
    await resumePendingTasks('project-1');
    await vi.waitFor(() => {
      expect(useAppStore.getState().nodes[0].data).toMatchObject({
        status: 'success', videoUrl: 'asset://recovered-video.mp4',
      });
      expect(getPendingTasksForProject('project-1')).toEqual([]);
    }, { timeout: 4000 }); // 历史记录异步落入 IndexedDB 后才允许确认并清空待续队列。
    expect(persistMedia).toHaveBeenCalledWith('data:video/mp4;base64,AQID', 'project-1', 'ai-video', 'Video', {
      mediaDownloadAccess: { providerConfigId: 'custom-video', origin: 'https://gateway.example' },
      signal: expect.any(AbortSignal),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('https://gateway.example/v1/videos/video-1/content',
      expect.objectContaining({ method: 'GET', headers: { Accept: 'video/mp4', Authorization: 'Bearer current-provider-key' } }));
  });

  it('keeps loading placeholders covered by a resumable image batch task', () => {
    const nodes = [
      {
        id: 'batch-source',
        data: {
          label: 'Batch source',
          type: 'ai-image',
          status: 'loading',
          batchGroupId: 'image-batch-1',
        } satisfies BaseNodeData,
      },
      {
        id: 'batch-placeholder',
        data: {
          label: 'Batch result 2',
          type: 'ai-image',
          status: 'loading',
          batchGroupId: 'image-batch-1',
        } satisfies BaseNodeData,
      },
    ];
    const task = {
      nodeId: 'batch-source',
      projectId: 'project-1',
      nodeType: 'ai-image',
      provider: 'apimart',
      taskId: 'remote-batch-task',
      taskType: 'apimart',
      batchCount: 2,
      submitted: true,
    } as const;

    expect([...getPendingTaskCoveredNodeIds(nodes, [task])]).toEqual([
      'batch-source',
      'batch-placeholder',
    ]);
    expect([...getPendingTaskCoveredNodeIds(nodes, [{ ...task, submitted: false }])])
      .toEqual(['batch-source', 'batch-placeholder']);
  });

  it('在多组批次中按任务顺序补入占位节点，缺失源和单张任务只覆盖自身', () => {
    const node = (id: string, batchGroupId: string) => ({ id, data: { label: id, type: 'ai-image', batchGroupId } as const });
    const nodes = [
      node('a-out', 'a'), node('b-out-2', 'b'), node('single-out', 'single'), node('b-out-1', 'b'),
      node('a-source', 'a'), node('single-source', 'single'), node('b-source', 'b'), node('other-b-source', 'b'),
    ];
    const task = (nodeId: string, batchCount = 2) => ({
      projectId: 'project-1', nodeId, nodeType: 'ai-image', provider: 'apimart',
      taskType: 'apimart', taskId: nodeId, submitted: true, batchCount,
    } as const);
    const covered = getPendingTaskCoveredNodeIds(nodes, [
      task('b-source'), task('missing'), task('single-source', 1), task('a-source'), task('other-b-source'),
    ]);
    expect([...covered]).toEqual([
      'b-source', 'missing', 'single-source', 'a-source', 'other-b-source', 'b-out-2', 'b-out-1', 'a-out',
    ]);
  });

  it('marks loading nodes without a pending task as recoverable errors', async () => {
    useAppStore.setState({
      nodes: [{
        id: 'orphan-node',
        type: 'ai-image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Orphan image',
          type: 'ai-image',
          status: 'loading',
        } satisfies BaseNodeData,
      }],
    });

    await resumePendingTasks('project-1');

    expect(useAppStore.getState().nodes[0].data).toMatchObject({
      status: 'error',
      error: '生成请求状态未知：本机没有可续查的任务 ID，请先到平台确认是否已生成，避免重复提交',
      mediaTaskState: 'submit_unknown',
    });
  });

  it('pauses every batch placeholder when connection configuration is missing without losing its remote task', async () => {
    useAppStore.setState({
      nodes: [
        {
          id: 'batch-source',
          type: 'ai-image',
          position: { x: 0, y: 0 },
          data: {
            label: 'Batch source',
            type: 'ai-image',
            status: 'loading',
            batchGroupId: 'image-batch-1',
          } satisfies BaseNodeData,
        },
        {
          id: 'batch-placeholder',
          type: 'ai-image',
          position: { x: 320, y: 0 },
          data: {
            label: 'Batch result 2',
            type: 'ai-image',
            status: 'loading',
            batchGroupId: 'image-batch-1',
          } satisfies BaseNodeData,
        },
      ],
    });
    savePendingTask({
      nodeId: 'batch-source',
      projectId: 'project-1',
      nodeType: 'ai-image',
      provider: 'general',
      providerConfigId: 'missing-provider',
      taskId: 'remote-batch-task',
      taskType: 'general',
      batchCount: 2,
      submitted: true,
    });

    await resumePendingTasks('project-1');
    await vi.waitFor(() => {
      expect(useAppStore.getState().nodes.map((node) => node.data.status))
        .toEqual(['idle', 'idle']);
    });
    expect(useAppStore.getState().nodes[1].data.mediaTaskState).toBe('paused');
    expect(getPendingTasksForProject('project-1')[0].taskId).toBe('remote-batch-task');
  });

  it('retains an unacknowledged task even when its node already displays a result', async () => {
    useAppStore.setState({
      nodes: [{
        id: 'finished-node',
        type: 'ai-image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Finished image',
          type: 'ai-image',
          status: 'success',
        } satisfies BaseNodeData,
      }],
    });
    savePendingTask({
      nodeId: 'finished-node',
      projectId: 'project-1',
      nodeType: 'ai-image',
      provider: 'apimart',
      taskId: 'remote-task',
      taskType: 'apimart',
      submitted: true,
    });

    await resumePendingTasks('project-1');

    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ taskId: 'remote-task', mediaRecoveryState: 'query_paused' });
  });

  it('keeps pending task records isolated by project', () => {
    savePendingTask({
      nodeId: 'node-1',
      projectId: 'project-1',
      nodeType: 'ai-video',
      provider: 'general',
      taskId: 'task-1',
      taskType: 'general',
      submitted: true,
    });
    savePendingTask({
      nodeId: 'node-2',
      projectId: 'project-2',
      nodeType: 'ai-video',
      provider: 'general',
      taskId: 'task-2',
      taskType: 'general',
      submitted: true,
    });

    expect(getPendingTasksForProject('project-1').map((task) => task.nodeId)).toEqual(['node-1']);
    expect(getPendingTasksForProject('project-2').map((task) => task.nodeId)).toEqual(['node-2']);
  });

  it('scrubs credentials and provider URLs from legacy pending task records', () => {
    useAppStore.setState((state) => ({
      config: {
        ...state.config,
        providers: {
          ...state.config.providers,
          apimart: {
            name: 'APIMart',
            apiKey: 'rotated-secret',
            baseUrl: 'https://current.example/v1',
          },
        },
      },
    }));
    localStorage.setItem('ai_canvas_pending_tasks', JSON.stringify([{
      nodeId: 'legacy-node',
      projectId: 'project-1',
      nodeType: 'ai-video',
      provider: 'apimart',
      taskId: 'task-legacy',
      taskType: 'apimart',
      apiKey: 'stale-secret',
      baseUrl: 'https://stale.example/v1',
      submitted: true,
    }]));

    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({
      nodeId: 'legacy-node',
      providerConfigId: 'apimart',
    });
    const persisted = localStorage.getItem('ai_canvas_pending_tasks') || '';
    expect(persisted).not.toContain('stale-secret');
    expect(persisted).not.toContain('stale.example');
    expect(persisted).not.toContain('apiKey');
  });

  it('never borrows another group’s download identity for synchronous delivery', async () => {
    useAppStore.setState((state) => ({ config: { ...state.config, providers: {
      original: { name: '原连接', baseUrl: 'https://gateway.example/v1', apiKey: 'a-fixture' },
      other: { name: '其他组', baseUrl: 'https://gateway.example/v1', apiKey: 'b-fixture' },
    } }, nodes: [{ id: 'identity-node', type: 'ai-image', position: { x: 0, y: 0 },
      data: { label: '图片', type: 'ai-image', status: 'idle' } satisfies BaseNodeData }] }));
    savePendingTask({ nodeId: 'identity-node', projectId: 'project-1', nodeType: 'ai-image', provider: 'general',
      providerConfigId: 'original', taskId: 'result-local', taskType: 'custom-protocol', submitted: true,
      resultUrls: ['https://gateway.example/result.png'], mediaRecoveryState: 'delivery_pending',
      mediaDownloadAccess: { providerConfigId: 'other', origin: 'https://gateway.example', auth: { type: 'bearer' } } });
    const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData');
    await resumeMediaNodeTask('identity-node');
    expect(persist).not.toHaveBeenCalled();
    expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ providerConfigId: 'original' });
    expect(getPendingTasksForProject('project-1')[0].mediaDownloadAccess).toBeUndefined();
  });

  it('resumes the original Relay group task using that connection’s current key', async () => {
    useAppStore.setState((state) => ({ config: { ...state.config, providers: {
      'relay-a': { name: 'A', catalogId: 'relayonapi', relayonGroup: 'image', apiKey: 'old-a-key', baseUrl: 'https://relayonapi.com/v1' },
      'relay-b': { name: 'B', catalogId: 'relayonapi', relayonGroup: 'default', apiKey: 'current-b-key', baseUrl: 'https://relayonapi.com/v1' },
    } }, nodes: [{ id: 'relay-node', type: 'ai-video', position: { x: 0, y: 0 }, data: {
      label: 'Video', type: 'ai-video', status: 'loading', prompt: 'scene',
    } satisfies BaseNodeData }] }));
    savePendingTask({ nodeId: 'relay-node', projectId: 'project-1', nodeType: 'ai-video', provider: 'general',
      providerConfigId: 'relay-a', taskId: 'original-relay-task', taskType: 'custom-protocol', submitted: true,
      protocolPoll: { method: 'GET', url: 'https://relayonapi.com/v1/videos/original-relay-task',
        statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], resultUrlPath: 'url', intervalMs: 3000 } });
    useAppStore.setState((state) => ({ config: { ...state.config, providers: { ...state.config.providers,
      'relay-a': { ...state.config.providers['relay-a'], apiKey: 'rotated-a-key' },
    } } }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'completed', url: 'https://cdn.example/video.mp4' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await resumePendingTasks('project-1');
    await vi.waitFor(() => expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'success' }));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith('https://relayonapi.com/v1/videos/original-relay-task',
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer rotated-a-key' }) }));
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('old-a-key');
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('current-b-key');
  });

  it.each(['valid', 'wrong-origin', 'none-auth', 'custom-prefix', 'chat-linked'] as const)(
    'resumes protected Relay video with only the correct original download descriptor (%s)', async (scenario) => {
      const baseUrl = 'https://api.relayonapi.com/v1', origin = 'https://api.relayonapi.com';
      const query = `${baseUrl}/videos/paid-relay`, content = `${query}/content`;
      useAppStore.setState((state) => ({ config: { ...state.config, providers: {
        'relay-test': { name: 'Relay fixture', catalogId: 'relayonapi', apiKey: 'relay-fixture', baseUrl },
      } }, nodes: [{ id: 'paid-video', type: 'ai-video', position: { x: 0, y: 0 },
        data: { label: '视频', type: 'ai-video', status: 'idle' } }] }));
      savePendingTask({ nodeId: 'paid-video', projectId: 'project-1', nodeType: 'ai-video', provider: 'general',
        providerConfigId: 'relay-test', taskId: 'paid-relay', taskType: 'custom-protocol', submitted: true,
        protocolPoll: { method: 'GET', url: query, auth: { type: 'bearer' }, statusPath: 'status',
          successValues: ['completed'], failureValues: ['failed'], errorPath: 'error.message', resultMimeType: 'video/mp4',
          intervalMs: 1, resultDownload: { url: content } },
        ...(scenario === 'chat-linked' ? { mediaContext: { projectId: 'project-1', messageId: 'fixture-chat',
          canvasNodeId: 'paid-video', deliveryMode: 'node+message' as const } } : {}),
        mediaDownloadAccess: { providerConfigId: 'relay-test',
          origin: scenario === 'wrong-origin' ? 'https://relayonapi.com' : origin,
          auth: scenario === 'none-auth' ? { type: 'none' } : { type: 'bearer',
            ...(scenario === 'custom-prefix' ? { prefix: 'Custom ' } : {}) } } });
      const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ status: 'completed' })))
        .mockResolvedValueOnce(new Response(new Uint8Array([1]), { headers: { 'Content-Length': String(64 * 1024 * 1024 + 1) } }));
      vi.stubGlobal('fetch', fetchMock);
      const fsCore = await import('../../src/services/fs/core');
      const desktop = vi.spyOn(fsCore, 'isTauriEnv').mockReturnValue(true);
      const persist = vi.spyOn(fileService, 'persistMediaUrlToProjectData').mockResolvedValue({
        filePath: '/private-fixture/video.mp4', mediaUrl: 'asset://saved-video', sourceUrl: 'asset://saved-video',
      });
      try {
        await resumeMediaNodeTask('paid-video').catch(() => undefined);
        expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method]))
          .toEqual(scenario === 'valid' ? [[query, 'GET']] : [[query, 'GET'], [content, 'GET']]);
        if (scenario === 'valid') {
          expect(persist).toHaveBeenCalledExactlyOnceWith(content, 'project-1', 'ai-video', '视频', expect.objectContaining({
            mediaDownloadAccess: { providerConfigId: 'relay-test', origin, auth: { type: 'bearer' } },
          }));
          expect(useAppStore.getState().nodes[0].data).toMatchObject({ output: 'asset://saved-video', sourceUrl: 'asset://saved-video' });
        } else {
          expect(persist).not.toHaveBeenCalled();
          expect(getPendingTasksForProject('project-1')[0]).toMatchObject({ taskId: 'paid-relay', submitted: true });
        }
        expect(getPendingTasksForProject('project-1').every((pending) => !pending.resultUrls?.includes(content))).toBe(true);
      } finally {
        desktop.mockRestore(); persist.mockRestore(); vi.unstubAllGlobals();
      }
    },
  );

  it('resumes declarative protocol tasks with credentials from the provider connection', async () => {
    useAppStore.setState((state) => ({
      config: {
        ...state.config,
        providers: {
          ...state.config.providers,
          'custom-agnes': {
            name: 'Agnes',
            apiKey: 'provider-secret',
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            catalogId: 'custom-openai',
          },
        },
      },
      nodes: [{
        id: 'agnes-video-node',
        type: 'ai-video',
        position: { x: 0, y: 0 },
        data: {
          label: 'Agnes video',
          type: 'ai-video',
          status: 'loading',
          prompt: 'A cinematic cat',
        } satisfies BaseNodeData,
      }],
    }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'completed',
      progress: 100,
      url: 'https://cdn.example/agnes.mp4',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    savePendingTask({
      nodeId: 'agnes-video-node',
      projectId: 'project-1',
      nodeType: 'ai-video',
      provider: 'general',
      providerConfigId: 'custom-agnes',
      taskId: 'video-1',
      taskType: 'custom-protocol',
      submitted: true,
      protocolPoll: {
        method: 'GET',
        url: 'https://apihub.agnes-ai.com/agnesapi?video_id=video-1',
        statusPath: 'status',
        successValues: ['completed'],
        failureValues: ['failed', 'error'],
        resultUrlPath: 'url',
        errorPath: 'error',
        progressPath: 'progress',
        intervalMs: 3000,
      },
    });

    await resumePendingTasks('project-1');

    await vi.waitFor(() => {
      expect(useAppStore.getState().nodes[0].data).toMatchObject({
        status: 'success',
        videoUrl: 'https://cdn.example/agnes.mp4',
      });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://apihub.agnes-ai.com/agnesapi?video_id=video-1',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer provider-secret' }),
      }),
    );
    expect(getPendingTasksForProject('project-1')).toEqual([]);
  });
});
