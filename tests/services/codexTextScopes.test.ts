import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import { CODEX_EXTERNAL_PROVIDER_ID } from '../../src/types/externalAgent';
import type { DramaCharacter } from '../../src/types/dramaAssets';
import type { StreamingCallOptions } from '../../src/services/ai/assistantStream';
import { makeCodexTextRef } from '../../src/services/ai/codexTextModel';
import { generateText } from '../../src/services/ai/generateText';
import { resolveVisionTextModel, reversePromptDraft } from '../../src/services/ai/reversePrompt';
import { captureShotInputs } from '../../src/services/director/directorShotService';
import { generateShotlistRows } from '../../src/services/shotlistService';
import { createPromptPolishSession } from '../../src/services/promptPolishService';
import { generateCharacterVoicePrompt } from '../../src/services/characterVoicePrompt';
import { polishCharacterVisualPrompt } from '../../src/services/characterVisualPromptPolish';
import { extractSeriesAssetsFromFullScript, resolveAssetExtractionTextModel } from '../../src/services/seriesAssetExtractionService';
import { extractEpisodeAssetCandidates } from '../../src/services/episodeAssetService';
import { createWorkbenchArticleSession } from '../../src/services/workbenchArticleService';
import { hashStoryGraphSource } from '../../src/services/storyGraphService';
import { extractStoryGraphCandidates } from '../../src/services/storyGraphExtractionService';

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), stream: vi.fn() }));
vi.mock('../../src/services/ai/assistantStream', () => ({
  resolveAssistantModel: mocks.resolve, streamAssistantReply: mocks.stream,
}));
vi.mock('../../src/services/ai/generateText', () => ({ generateText: vi.fn() }));

const model = makeCodexTextRef('test-model', 'a'.repeat(64), 'low');
const provider = CODEX_EXTERNAL_PROVIDER_ID;
const projectId = 'episode';
const nodeId = 'shot';
const nonce = process.env.AI_CANVAS_VERIFY_NONCE ?? '镜头';
const text = vi.mocked(generateText);
const character: DramaCharacter = {
  id: 'hero', key: 'hero', kind: 'character', name: '林海', identity: '列车长', summary: '在车站工作',
  visualNotes: '深蓝色制服', importance: 'main', confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual',
};

beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready', activeNodeId: nodeId,
    projects: [
      { id: 'series', name: '故事', createdAt: 1, updatedAt: 1, series: { script: '雨夜，林海走向站台。' } },
      { id: projectId, parentId: 'series', name: '第一集', createdAt: 1, updatedAt: 1, episodeScript: '林海站在雨中。',
        settings: { defaultModels: { text: model } } },
    ],
    nodes: [{ id: nodeId, type: 'ai-director', position: { x: 0, y: 0 }, data: {
      type: 'ai-director', label: '导演台', directorInstanceId: 'one', directorRuntimeKind: 'ai-cinema', prompt: '列车进站',
    } }],
  });
  mocks.resolve.mockReturnValue({ selectionId: model, transport: 'codex', supportsTools: false, supportsVision: false });
  mocks.stream.mockImplementation(async (request: StreamingCallOptions) => {
    request.onEvent({ type: 'text.delta', delta: '雨夜站台' });
    request.onEvent({ type: 'done', finishReason: 'stop' });
    return '雨夜站台';
  });
});

describe('Codex 文本业务上下文', () => {
  it.each(['ai-cinema', 'ai-threejs'] as const)('导演台 %s 仅处理显式引用，分镜和镜头识别图片后零转发 ' + nonce, async (runtime) => {
    const { generateText: route } = await vi.importActual<typeof import('../../src/services/ai/generateText')>(
      '../../src/services/ai/generateText',
    );
    text.mockImplementation(route);
    const execution = await import('../../src/services/ai/codexTextExecution');
    const send = vi.spyOn(execution, 'executeCodexText').mockResolvedValue('已生成');
    const position = { x: 0, y: 0 };
    const data = { ...useAppStore.getState().nodes[0].data, directorRuntimeKind: runtime };
    useAppStore.setState({ nodes: [
      { id: nodeId, type: 'ai-director', position, data },
      { id: 'sheet', type: 'ai-shotlist', position, data: { type: 'ai-shotlist', label: '分镜表' } },
      { id: 'frame', type: 'source-image', position, data: { type: 'source-image', label: '原画', imageUrl: 'asset://localhost/frame.png' } },
    ], edges: [{ id: 'ref', source: 'frame', target: nodeId }] });
    const context = { projectId, nodeId, data, signal: new AbortController().signal, assertFresh: vi.fn() };
    const request = (description: string) => captureShotInputs(runtime, { model, provider, nodeId, description })
      .requestText(description, context);
    const reference = '@{frame:原画}';
    await expect(request(reference)).rejects.toThrow('Codex 当前仅支持文字');
    await expect(generateShotlistRows('sheet', reference, model, provider)).rejects.toThrow('Codex 当前仅支持文字');
    expect(send).not.toHaveBeenCalled();
    await expect(request(nonce)).resolves.toBe('已生成');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ prompt: nonce, scope: { projectId, nodeId } }));
    expect(send).toHaveBeenCalledOnce();
  });

  it('图谱允许长模型引用，并按分集与来源隔离提取内容', async () => {
    const ref = makeCodexTextRef('x'.repeat(128), 'b'.repeat(64), 'high');
    const contents = '雨中车站';
    const sourceHash = await hashStoryGraphSource(contents);
    text.mockResolvedValue(JSON.stringify({ nodes: [], edges: [] }));
    await extractStoryGraphCandidates({ seriesId: 'series', sessionId: 's1', graphId: 'graph', graphRevision: 0,
      model: { model: ref, provider, fingerprint: 'c'.repeat(64) },
      sources: ['p1', 'p2'].map((episodeId) => ({ episodeId, part: 'script', sourceHash, text: contents })),
    }, { assertCurrent: vi.fn() });
    expect(text.mock.calls.map(([params]) => params.codexScope?.projectId)).toEqual(['p1', 'p2']);
    expect(text.mock.calls[0][0].codexScope?.objectType).toBe('story-graph');
  });

  it('电影镜头、节点润色和文本反推共享项目与节点，导演台不隐式带入连线媒体', async () => {
    text.mockResolvedValue('雨夜站台');
    const shot = captureShotInputs('ai-cinema', { model, provider, nodeId, description: '列车进站' });
    await shot.requestText('镜头', { projectId, nodeId, signal: new AbortController().signal,
      assertFresh: vi.fn(), data: useAppStore.getState().nodes[0].data });
    const session = createPromptPolishSession(nodeId);
    try {
      await session.run({ instruction: '细化', onPreview: vi.fn() });
    } finally { session.cancel(); }
    const codexScope = { projectId, nodeId };
    await reversePromptDraft({ kind: 'text', model, provider, imageUrls: [], sourceText: '列车进站', codexScope }, 'positive');
    expect(text.mock.calls[0][0]).toMatchObject({ codexScope });
    expect(text.mock.calls[0][0]).not.toHaveProperty('nodeId');
    expect(mocks.stream).toHaveBeenCalledWith(expect.objectContaining({ codexScope, tools: [] }));
    expect(text.mock.calls[1][0]).toMatchObject({ codexScope });
  });

  it('选择项目默认 Codex 即可独立提取全剧和本集资产，不需要普通厂商配置', async () => {
    text.mockResolvedValue(JSON.stringify({ kind: 'character', items: [] }));
    expect(resolveAssetExtractionTextModel(projectId)).toMatchObject({ model, provider });
    await extractSeriesAssetsFromFullScript({ projectId, seriesId: 'series', kind: 'character' });
    await extractEpisodeAssetCandidates({ episodeId: projectId, kind: 'character' });
    expect(text.mock.calls[0][0]).toMatchObject({ model, provider, codexScope: { projectId, objectType: 'series-assets' } });
    expect(text.mock.calls[1][0]).toMatchObject({ model, provider, codexScope: { projectId, objectType: 'episode-assets' } });
  });

  it('项目默认 Codex 引用损坏时不转投全局普通模型', () => {
    useAppStore.setState((state) => ({
      projects: state.projects.map((item) => ({ ...item, settings: { defaultModels: { text: provider + '/invalid' } } })),
      config: { ...state.config, assistantModelId: 'fallback',
        providers: { ...state.config.providers, local: { name: 'local', baseUrl: 'https://example.invalid', apiKey: '' } },
        generalModels: [{ id: 'fallback', name: '备用', modelId: 'test', category: 'text', providerConfigId: 'local' }] },
    }));
    expect(resolveAssetExtractionTextModel(projectId)).toBeNull();
    expect(text).not.toHaveBeenCalled();
  });

  it('项目默认 Codex 不能用于图像反推，不预选另一个厂商', () => {
    useAppStore.setState((state) => ({ config: { ...state.config,
      generalModels: [{ id: 'vision', name: '识图模型', modelId: 'gpt-4o', category: 'text', providerConfigId: 'local' }],
    } }));
    expect(resolveVisionTextModel()).toBeNull();
    expect(text).not.toHaveBeenCalled();
  });

  it('同一角色的外观和音色共用对象，未进入项目时不能串用通用会话', async () => {
    const signal = new AbortController().signal;
    await polishCharacterVisualPrompt('制服', projectId, signal, model, character.id);
    await generateCharacterVoicePrompt(character, projectId, signal);
    await generateCharacterVoicePrompt(character, undefined, signal);
    const codexScope = { projectId, objectType: 'character', objectId: character.id };
    expect(mocks.stream.mock.calls[0][0].codexScope).toEqual(codexScope);
    expect(mocks.stream.mock.calls[1][0].codexScope).toEqual(codexScope);
    expect(mocks.stream.mock.calls[2][0].codexScope.projectId).toBeNull();
  });

  it('工作台按文章类型和目标隔离候选，同一集的大纲与剧本不混用', async () => {
    for (const kind of ['outline', 'script'] as const) {
      const target = { kind, episodeId: projectId };
      const applyTarget = vi.fn();
      const editor = createWorkbenchArticleSession({ readTarget: () => ({ target, projectId, key: kind,
        label: kind, content: '原文', version: 1 }), applyTarget });
      await editor.handle({ type: 'article_generate', target, instruction: '整理结构' });
      expect(applyTarget).not.toHaveBeenCalled();
      expect(mocks.stream).toHaveBeenLastCalledWith(expect.objectContaining({
        codexScope: { projectId, objectType: 'article', objectId: kind + ':' + projectId },
      }));
    }
  });
});
