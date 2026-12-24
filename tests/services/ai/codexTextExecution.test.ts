import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { generateText, generateTextResult } from '../../../src/services/ai/generateText';
import { executeCodexText as execute } from '../../../src/services/ai/codexTextExecution';
import { makeCodexTextRef } from '../../../src/services/ai/codexTextModel';
import { CODEX_EXTERNAL_PROVIDER_ID as provider, type ExternalAgentRequest } from '../../../src/types/externalAgent';
import { TextVideoInputError } from '../../../src/services/ai/textVideoInput';
import { executePluginUiHostEffect } from '../../../src/services/plugins/pluginRuntime';
import { captureLegacyCanvasContext } from '../../../src/services/projectExecutionContext';
import { customNodePlugin } from '../plugins/pluginRuntime/pluginFixtures';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), status: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: bridge.invoke, Channel: class { onmessage?: (event: unknown) => void },
}));
vi.mock('../../../src/services/chat/externalAgents/externalAgentRegistry', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/externalAgents/externalAgentRegistry')>(),
  getExternalAgentStatus: bridge.status,
}));

const executionFingerprint = 'a'.repeat(64);
const model = makeCodexTextRef('a', executionFingerprint, 'high');
const other = makeCodexTextRef('b', executionFingerprint, 'low');
const scope = { projectId: 'project-1', nodeId: 'node-1' };
const prompt = process.env.AI_CANVAS_VERIFY_NONCE ?? '分镜';
const request = { model, prompt, scope };
const response = { text: '结果', usageKnown: false };
const starts = () => bridge.invoke.mock.calls.filter(([command]) => command === 'codex_runtime_start')
  .map(([, args]) => args.request as ExternalAgentRequest);
const thread = ({ projectId, conversationId, chatSessionId, expectedFingerprint }: ExternalAgentRequest) =>
  [projectId, conversationId, chatSessionId, expectedFingerprint];
const position = { x: 0, y: 0 };

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: scope.projectId, nodes: [
    { id: scope.nodeId, type: 'ai-text', position, data: { type: 'ai-text', label: '文本' } },
    { id: 'src', type: 'ai-text', position, data: { type: 'ai-text', label: '原文', output: prompt } },
    { id: 'video', type: 'ai-video', position, data: { type: 'ai-video', label: '视频', videoUrl: 'https://example.invalid/v.mp4' } },
    { id: 'audio', type: 'ai-audio', position, data: { type: 'ai-audio', label: '音频', audioUrl: 'https://example.invalid/a.mp3' } },
  ], edges: [] });
  bridge.status.mockReset().mockResolvedValue({ available: true, executionFingerprint, models: [
    { id: 'a', reasoningEfforts: ['high'] }, { id: 'b', reasoningEfforts: ['low'] },
  ] });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command !== 'codex_runtime_start') throw new Error('unexpected IPC');
    return response;
  });
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected HTTP'); }));
});

afterEach(() => vi.unstubAllGlobals());

describe('共享 Codex 文字任务', () => {
  it('普通生成与弹窗跨模型和档位续接同一节点，文字引用保留正文', async () => {
    await expect(generateTextResult({ provider, model, nodeId: scope.nodeId, prompt: '@{src:原文}' })).resolves.toEqual({ text: response.text });
    await expect(generateText({ provider, model: other, prompt, codexScope: { ...scope, objectType: 'dialog', objectId: 'other' } }))
      .resolves.toBe(response.text);
    const [a, b] = starts();
    expect(a).toMatchObject({ stageId: 'chat', projectId: scope.projectId, directChat: true, modelId: 'a', effort: 'high',
      systemPrompt: '', userPrompt: prompt, expectedFingerprint: executionFingerprint });
    expect(a.chatSessionId).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toHaveProperty('outputSchema');
    expect(a.invocationId).not.toBe(b.invocationId);
    expect(b).toMatchObject({ modelId: 'b', effort: 'low' });
    expect(thread(a)).toEqual(thread(b));
    expect(fetch).not.toHaveBeenCalled();
    if (/^[a-zA-Z]\d+$/.test(prompt)) process.stdout.write(`Codex node prompt: ${a.userPrompt}\n`);
  });

  it('项目、不同节点和无节点对象分开，特殊字符不会碰撞', async () => {
    for (const target of [scope, { ...scope, projectId: 'project-2' }, { ...scope, nodeId: 'node/2' },
      { projectId: scope.projectId, objectType: 'a:b', objectId: 'c' },
      { projectId: scope.projectId, objectType: 'a', objectId: 'b:c' },
      { projectId: scope.projectId, objectType: 'a', objectId: 'b:c' }]) {
      await execute({ ...request, scope: target });
    }
    const ids = starts().map((value) => JSON.stringify(thread(value)));
    expect(new Set(ids).size).toBe(5);
    expect(ids[4]).toBe(ids[5]);
  });

  it('缺少稳定对象时优先原生单轮，指定档位或流式时也不复用其他请求', async () => {
    await execute({ ...request, scope: undefined, model: makeCodexTextRef('a', executionFingerprint) });
    await execute({ ...request, scope: { projectId: null, nodeId: scope.nodeId } });
    await execute({ ...request, scope: { projectId: scope.projectId } });
    const [once, first, next] = starts();
    expect(once.chatSessionId).toBeUndefined();
    expect(once.directChat).toBeFalsy();
    expect(first.chatSessionId).toBeTruthy();
    expect(thread(first)).not.toEqual(thread(next));
    expect(next.effort).toBe('high');
  });

  it('另一分集的剧本文字不能展开当前画布的同名节点', async () => {
    const script = '原文里的字面标记 @{src:原文}';
    await generateText({ prompt: script, model, provider,
      codexScope: { projectId: 'other', objectType: 'episode-assets', objectId: 'characters' } });
    expect(starts()[0].userPrompt).toBe(script);
  });

  it('同一节点按顺序调用，排队取消不提交，其他节点可并发', async () => {
    let finish!: () => void;
    bridge.invoke.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(response); }));
    const first = execute(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const controller = new AbortController();
    const cancelled = execute({ ...request, signal: controller.signal });
    const second = execute({ ...request, model: other });
    await execute({ ...request, scope: { ...scope, nodeId: 'node-2' } });
    expect(starts()).toHaveLength(2);
    expect(thread(starts()[0])).not.toEqual(thread(starts()[1]));
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    finish();
    await Promise.all([first, second]);
    expect(starts()).toHaveLength(3);
    expect(thread(starts()[0])).toEqual(thread(starts()[2]));
  });

  it('检查授权期间切换项目，不会再提交原项目节点的请求', async () => {
    const status = await bridge.status();
    bridge.status.mockImplementationOnce(async () => {
      useAppStore.setState({ currentProjectId: 'other' });
      return status;
    });
    await expect(generateText({ provider, model, prompt, codexScope: scope })).rejects.toMatchObject({ name: 'AbortError' });
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('插件即使提供伪造的模型目录，也不能借用 Codex 连接或线程', async () => {
    useAppStore.setState({
      projects: [{ id: scope.projectId, name: '项目', createdAt: 1, updatedAt: 1 }],
      projectLoadStatus: 'ready', installedPlugins: [customNodePlugin],
    });
    const state = useAppStore.getState();
    const context = { ...scope, pluginId: customNodePlugin.id, permissions: customNodePlugin.manifest.permissions };
    const result = await executePluginUiHostEffect({
      ...context, title: '文本', trustedMediaReferences: new Set(),
      resourceReadContext: {
        ...context, state, invocationId: 'plugin', baseRevision: state.getCurrentRevision(), expectedContext: captureLegacyCanvasContext(state)!,
        sourceDigest: customNodePlugin.sourceDigest!, revisionDigest: customNodePlugin.revisionDigest!,
      },
      models: [{ provider, id: model, name: '测试', category: 'text' }],
      effect: { type: 'model.generate', modelId: model, prompt },
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('模型不在当前可调用列表中') });
    expect(bridge.status).not.toHaveBeenCalled();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('流式只收本次增量，取消后不转发或重复启动', async () => {
    const controller = new AbortController(), onDelta = vi.fn();
    bridge.invoke.mockImplementation(async (command, args) => {
      if (command === 'codex_runtime_cancel') return true;
      const { request: { invocationId }, onProgress } = args;
      onProgress.onmessage({ invocationId: 'wrong', delta: '旧' });
      onProgress.onmessage({ invocationId, delta: '现在' });
      controller.abort();
      onProgress.onmessage({ invocationId, delta: '过期' });
      return response;
    });
    await expect(execute({ ...request, signal: controller.signal, onDelta })).rejects.toMatchObject({ name: 'AbortError' });
    expect(onDelta).toHaveBeenCalledExactlyOnceWith('现在');
    expect(bridge.invoke.mock.calls.map(([command]) => command)).toEqual(['codex_runtime_start', 'codex_runtime_cancel']);
  });

  it('失效账号、模型、档位和损坏引用不会改用其他提供商', async () => {
    for (const invalid of [makeCodexTextRef('a', 'b'.repeat(64)), makeCodexTextRef('a', executionFingerprint, 'xhigh'),
      makeCodexTextRef('gone', executionFingerprint), provider + '/broken']) {
      await expect(generateText({ provider, model: invalid, prompt })).rejects.toThrow('重新选择模型');
    }
    await expect(generateText({ provider: 'general', model, prompt })).rejects.toThrow('重新选择模型');
    await expect(generateText({ provider, model: 'general/text', prompt })).rejects.toThrow('重新选择模型');
    await expect(execute({ ...request, prompt: '中'.repeat(90_000) })).rejects.toThrow('过长');
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('引用图片、视频、音频和直接传入的媒体均在启动前拒绝，不取视频截图', async () => {
    const reject = async (task: Promise<string>) => {
      await expect(task).rejects.toBeInstanceOf(TextVideoInputError);
      await expect(task).rejects.toThrow('仅支持文字');
    };
    for (const text of ['@{video:视频}', '@{audio:音频}', '@image{chat-ref-x|图片}', 'data:image/png;base64,AAA']) {
      await reject(generateText({ provider, model, prompt: text }));
    }
    await reject(generateText({ provider, model, prompt, imageUrls: ['https://example.invalid/test.png'] }));
    const prepareFrameFallback = vi.fn();
    await reject(generateText({ provider, model, prompt }, {
      reference: { kind: 'video', origin: 'prompt', role: 'reference', url: 'https://example.invalid/video.mp4' },
      assertCurrent: vi.fn(), prepareFrameFallback,
    }));
    useAppStore.setState({ edges: [{ id: 'edge', source: 'audio', target: scope.nodeId }] });
    await reject(generateText({ provider, model, prompt, nodeId: scope.nodeId }));
    expect(prepareFrameFallback).not.toHaveBeenCalled();
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await expect(generateText({ provider, model, prompt, codexScope: scope })).resolves.toBe(response.text);
  });

  it('原生结果不明只回查，不转发 HTTP 或自动重投', async () => {
    bridge.invoke.mockRejectedValueOnce(new Error('private error')).mockResolvedValueOnce(null);
    await expect(generateText({ provider, model, prompt })).rejects.toThrow('请先核实');
    expect(bridge.invoke.mock.calls.map(([command]) => command)).toEqual(['codex_runtime_start', 'codex_runtime_collect']);
    expect(fetch).not.toHaveBeenCalled();
  });
});
