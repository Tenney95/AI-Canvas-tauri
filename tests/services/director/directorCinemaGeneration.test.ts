import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { generateText } from '../../../src/services/ai/generateText';
import { writeImmutableProjectFile } from '../../../src/services/fs/projectFiles';
import { cinemaExample } from '../../../src/services/director/cinema/blueprints';
import {
  buildCinemaPrompt, cancelCinemaGeneration, generateCinemaNode, requestCinemaCandidate,
} from '../../../src/services/director/cinema/generation';
import { saveCinemaScene } from '../../../src/services/director/cinema/service';

vi.mock('../../../src/services/ai/generateText', () => ({ generateText: vi.fn() }));
vi.mock('../../../src/services/fs/projectFiles', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/projectFiles')>(), writeImmutableProjectFile: vi.fn(),
}));
vi.mock('../../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../../src/services/fileService')>(), isTauriEnv: () => true,
}));

const nodeId = 'film';
const state = useAppStore.getState;
const data = () => state().nodes.find((n) => n.id === nodeId)!.data;
const input = { nodeId, description: '银色伴飞', model: 'general/local', provider: 'general', expected: undefined };
const scene = cinemaExample();
const target = { actorId: 'ship', partId: 'wings' };
const edit = { scene, target };
const reply = { ...target, design: { kind: 'wings', style: 'gull', color: '#4488ab', trim: '#aa7733' } };
const text = vi.mocked(generateText);
const write = vi.mocked(writeImmutableProjectFile);
const aborted = { name: 'AbortError' };

beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'a', projectLoadStatus: 'ready',
    projects: ['a', 'b'].map((id) => ({ id, name: id, createdAt: 1, updatedAt: 1 })),
    nodes: [
      { id: nodeId, type: 'ai-director', position: { x: 0, y: 0 }, data: {
        type: 'ai-director', label: '导演台', directorInstanceId: 'one', directorRuntimeKind: 'ai-cinema',
        directorCinemaPrompt: '最初的提示词', status: 'success',
      } },
      { id: 'ref', type: 'source-video', position: { x: 1, y: 0 },
        data: { type: 'source-video', label: '参考', videoUrl: 'asset://example.mp4' } },
    ],
  });
  text.mockResolvedValue(JSON.stringify(reply));
  write.mockImplementation(async ({ reference }) => ({ ...reference, created: true }));
});

describe('AI 电影动画 · 模型请求和采用边界', () => {
  it('sends selected geometry only, previews without a write, and never stores the local instruction', async () => {
    const original = JSON.stringify(scene);
    const candidate = await requestCinemaCandidate({ ...input, edit });
    const prompt = text.mock.calls[0][0].prompt;
    expect(prompt).toContain(JSON.stringify(scene.actors[0].parts[1]));
    expect(prompt).not.toContain(JSON.stringify(scene.actors[0].parts[0].pieces));
    expect(prompt).not.toContain('keyframes');
    expect(prompt).toContain(input.description);
    expect(prompt).not.toContain('asset://');
    expect(JSON.stringify(scene)).toBe(original);
    expect(write).not.toHaveBeenCalled();
    expect(candidate.scene.actors[0].keyframes).toBe(scene.actors[0].keyframes);
    expect(candidate.scene.camera).toBe(scene.camera);
    await saveCinemaScene(nodeId, candidate.scene, undefined, undefined, candidate.source);
    expect(data().directorCinemaPrompt).toBe('最初的提示词');
    expect(data().directorCinemaModel).toBe('general/local');
    expect(JSON.stringify(data())).not.toContain(input.description);
    expect(write).toHaveBeenCalledOnce();
  });

  it('uses explicit video and text context, while omitting local URLs and implicit nodes', async () => {
    text.mockResolvedValue(JSON.stringify(scene));
    const description = '@{ref:片段} 参考它的色调和节奏，@{other:颜色}';
    const candidate = await requestCinemaCandidate({ ...input, description });
    expect(text.mock.calls[0][0].prompt).toContain('参考视频1 参考它的色调和节奏，@{other:颜色}');
    expect(text.mock.calls[0][0].prompt).not.toContain('asset://');
    expect(text.mock.calls[0][1]?.reference).toMatchObject({ sourceNodeId: 'ref', url: 'asset://example.mp4' });
    expect(write).not.toHaveBeenCalled();
    await saveCinemaScene(nodeId, candidate.scene, undefined, undefined, candidate.source);
    expect(data().directorCinemaPrompt).toBe(description);
    expect(buildCinemaPrompt('重新设计', { scene, target: { actorId: 'ship' } })).toContain(JSON.stringify(scene.actors[0].parts));
  });

  it.each(['wrongPart', 'camera', 'path', 'badJson', 'injection', 'wrongActor', 'wrongShape'])('rejects %s without touching the original', async (kind) => {
    const original = data();
    const invalid: Record<string, unknown> = {
      wrongPart: { ...reply, partId: 'engines' }, camera: { ...reply, camera: {} }, path: { ...reply, keyframes: [] },
      injection: { ...reply, url: 'https://invalid.example/model.glb' }, wrongActor: { ...reply, actorId: 'different' },
      wrongShape: { ...target, pieces: [{ geometry: { kind: 'mesh', source: 'bad' } }] },
    };
    text.mockResolvedValue(kind === 'badJson' ? '<script>bad</script>' : JSON.stringify(invalid[kind]));
    await expect(requestCinemaCandidate({ ...input, edit })).rejects.toThrow('造型不合规');
    expect(data()).toBe(original);
    expect(write).not.toHaveBeenCalled();
  });

  it('cancels an uncooperative provider, ignores late output, and does not block the next request', async () => {
    let finish!: (reply: string) => void;
    text.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const request = generateCinemaNode(input);
    expect(data().status).toBe('loading');
    await expect(requestCinemaCandidate({ ...input, edit })).rejects.toThrow('正在生成');
    cancelCinemaGeneration(nodeId);
    await expect(request).rejects.toMatchObject(aborted);
    expect(text.mock.calls[0][0].signal?.aborted).toBe(true);
    expect(data().status).toBe('success');
    text.mockResolvedValue(JSON.stringify(cinemaExample('rail')));
    await generateCinemaNode(input);
    const second = data();
    finish(JSON.stringify(scene));
    await Promise.resolve();
    expect(data()).toBe(second);
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(new TextDecoder().decode(write.mock.calls[0][0].data)).title).toBe('雪原列车');
  });

  it('cancels generation at the editor signal and does not write a returned model proposal', async () => {
    const controller = new AbortController();
    text.mockImplementationOnce(async () => { controller.abort(); return JSON.stringify(reply); });
    await expect(requestCinemaCandidate({ ...input, signal: controller.signal, edit })).rejects.toMatchObject(aborted);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['project', 'node', 'runtime', 'revision', 'source', 'prompt', 'model', 'default', 'file'])(
    'rejects stale %s both on receipt and at late acceptance', async (kind) => {
      const mutate = () => {
        switch (kind) {
          case 'project': useAppStore.setState({ currentProjectId: 'b' }); break;
          case 'node': state().updateNodeDataTransient(nodeId, { directorInstanceId: 'two' }); break;
          case 'runtime': state().updateNodeDataTransient(nodeId, { directorRuntimeKind: 'ai-threejs' }); break;
          case 'source': state().updateNodeDataTransient('ref', { videoUrl: 'asset://changed.mp4' }); break;
          case 'prompt': state().updateNodeDataTransient(nodeId, { directorCinemaPrompt: 'changed' }); break;
          case 'model': state().updateNodeDataTransient(nodeId, { directorCinemaModel: 'other' }); break;
          case 'default': useAppStore.setState({ projects: state().projects.map((p) => ({
            ...p, settings: { defaultModels: { text: 'other' } },
          })) }); break;
          case 'file': state().updateNodeDataTransient(nodeId, { directorCinemaScene: {
            kind: 'project-file', relativePath: `director/cinema/${'a'.repeat(64)}.json`, sha256: 'a'.repeat(64), bytes: 1,
          } }); break;
          default: state().incrementRevision();
        }
      };
      const options = { ...input, description: '@{ref:参考} 机翼', edit };
      const candidate = await requestCinemaCandidate(options);
      text.mockImplementationOnce(async () => { mutate(); return JSON.stringify(reply); });
      await expect(requestCinemaCandidate(options)).rejects.toMatchObject(aborted);
      const changed = data();
      await expect(saveCinemaScene(nodeId, candidate.scene, undefined, undefined, candidate.source)).rejects.toMatchObject(aborted);
      expect(data()).toBe(changed);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it('does not publish a candidate whose source changes during disk IO', async () => {
    const candidate = await requestCinemaCandidate({ ...input, description: '@{ref:参考} 翼尖', edit });
    write.mockImplementationOnce(async ({ reference }) => {
      state().updateNodeDataTransient('ref', { videoUrl: 'asset://different.mp4' });
      return { ...reference, created: true };
    });
    await expect(saveCinemaScene(nodeId, candidate.scene, undefined, undefined, candidate.source)).rejects.toMatchObject(aborted);
    expect(data().directorCinemaScene).toBeUndefined();
  });

  it('fails closed on malformed full shots and does not submit blank or oversized descriptions', async () => {
    for (const description of ['  ', 'a'.repeat(12001)]) {
      await expect(generateCinemaNode({ ...input, description })).rejects.toThrow('请填写');
    }
    expect(text).not.toHaveBeenCalled();
    text.mockResolvedValue(JSON.stringify({ ...scene, source: 'return arbitrary code' }));
    await expect(generateCinemaNode(input)).rejects.toThrow('镜头数据不合规');
    expect(data().directorCinemaScene).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });
});
