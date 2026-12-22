import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { executeGeneration } from '../../../src/services/generationService';
import { generationInputSnapshot } from '../../../src/services/chat/canvasNodeVersion';
import { generateText } from '../../../src/services/ai/generateText';
import { writeImmutableProjectFile } from '../../../src/services/fs/projectFiles';

vi.mock('../../../src/services/ai/generateText', () => ({ generateText: vi.fn() }));
vi.mock('../../../src/services/fs/projectFiles', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/projectFiles')>(), writeImmutableProjectFile: vi.fn(),
}));
vi.mock('../../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../../src/services/fileService')>(), isTauriEnv: () => true,
}));

const state = useAppStore.getState;
const nodeId = 'movie', projectId = 'cinema-project';
const data = () => state().nodes.find((n) => n.id === nodeId)!.data;
const prompt = '穿过雾中的峡湾，飞行器掠过镜头';
const dialog = { silent: true, directorCinema: 'node-dialog' } as const;
const submit = () => executeGeneration(nodeId, undefined, undefined, undefined, undefined, dialog);

beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready', activeNodeId: nodeId,
    projects: [{ id: projectId, name: '导演', createdAt: 1, updatedAt: 1, settings: { defaultModels: { text: 'general/local' } } }],
    nodes: [
      { id: nodeId, type: 'ai-director', position: { x: 0, y: 0 }, data: {
        type: 'ai-director', label: '导演台', directorRuntimeKind: 'ai-cinema', directorCinemaPrompt: prompt,
        prompt: '原预演', directorPrevisPrompt: '原预演', model: 'general/legacy', provider: 'general', role: 'source',
      } },
      { id: 'ref', type: 'source-text', position: { x: 1, y: 0 }, data: { type: 'source-text', label: '造型', output: '银色' } },
    ],
  });
  vi.mocked(generateText).mockResolvedValue(JSON.stringify({
    schemaVersion: 1, title: '穿越', duration: 12, aspectRatio: '2.39:1', score: 'swell',
    environment: { landscape: 'fjord', sky: 'dawn', haze: 1, portal: true, seed: 84 }, camera: { rig: 'chase' },
    actors: [{ id: 'ship', name: '飞行器', scale: 1, route: 'flight', design: { kind: 'interceptor', wings: 'delta', engines: 2 } }],
  }));
  vi.mocked(writeImmutableProjectFile).mockImplementation(async ({ reference }) => ({ ...reference, created: true }));
});

describe('AI 电影动画 · 节点提交', () => {
  it('uses the cinema prompt and project model while preserving previous mode inputs', async () => {
    expect(await submit()).toEqual({ success: true });
    expect(generateText).toHaveBeenCalledOnce();
    expect(vi.mocked(generateText).mock.calls[0][0]).toMatchObject({ model: 'general/local', provider: 'general', nodeId });
    const text = vi.mocked(generateText).mock.calls[0][0].prompt;
    expect(text).toContain(prompt);
    expect(text).not.toContain('原预演');
    expect(writeImmutableProjectFile).toHaveBeenCalledOnce();
    expect(data()).toMatchObject({ prompt: '原预演', directorPrevisPrompt: '原预演', model: 'general/legacy',
      directorCinemaModel: 'general/local', directorCinemaProvider: 'general', directorCinemaPrompt: prompt, status: 'success' });
    expect(data().directorCinemaScene?.relativePath).toMatch(/^director\/cinema\/[a-f0-9]{64}\.json$/);
  });

  it('includes references only in movie input, keeping old generation state independent', () => {
    const before = generationInputSnapshot(data(), {});
    state().onConnect({ source: 'ref', target: nodeId, sourceHandle: null, targetHandle: null });
    expect(data().directorCinemaPrompt).toBe(prompt + ' @{ref:造型}');
    expect(generationInputSnapshot(data(), {})).not.toBe(before);
    expect(data().prompt).toBe('原预演');
    expect(data().directorPrevisPrompt).toBe('原预演');
    state().updateNodeDataTransient(nodeId, { directorRuntimeKind: 'ai-threejs' });
    state().onEdgesChange([{ type: 'remove', id: state().edges[0].id }]);
    expect(data().directorCinemaPrompt?.trim()).toBe(prompt);
    expect(data().prompt).toBe('原预演');
  });

  it('does not expose film generation to generic batch, agent or MCP calls', async () => {
    expect((await executeGeneration(nodeId)).success).toBe(false);
    expect((await executeGeneration(nodeId, 'replace', undefined, undefined, { assertFresh: vi.fn() }, dialog)).success).toBe(false);
    expect(generateText).not.toHaveBeenCalled();
  });

  it('never forwards a cleared choice or a local workflow to the text generator', async () => {
    for (const model of ['', 'comfyui/workflow']) {
      state().updateNodeDataTransient(nodeId, { directorCinemaModel: model, directorCinemaProvider: 'comfyui' });
      expect((await submit()).success).toBe(false);
    }
    expect(generateText).not.toHaveBeenCalled();
    expect(writeImmutableProjectFile).not.toHaveBeenCalled();
  });
});
