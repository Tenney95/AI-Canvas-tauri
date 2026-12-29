/**
 * shotlistService — 回归测试：本集与镜头行操作。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ generateText: vi.fn() }));
vi.mock('../../src/services/ai/generateText', () => ({ generateText: mocks.generateText }));
import { useAppStore } from '../../src/store/useAppStore';
import { buildShotlistAssistantPrompt, createEpisodeShotlist, generateShotlistRows, updateShotlistRows } from '../../src/services/shotlistService';
import { applyProjectDefaultsToNodeData } from '../../src/services/projectSettingsService';
import { prepareShotlistProduction } from '../../src/services/shotlistProductionService';
import { buildShotlistVideoDraft } from '../../src/services/shotlistPromptService';
import { buildShotlistRowMentionId, type ShotRow } from '../../src/types/shotlist';

const row: ShotRow = { id: 'r1', shotNo: '1', content: '站台等待', dialogue: '列车来了', duration: 4,
  frame: { nodeId: 'image-1', kind: 'image', filePath: 'private-image-path' } };

beforeEach(() => {
  mocks.generateText.mockReset();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: 'ep', projectLoadStatus: 'ready', recordOutputHistory: vi.fn(), showToast: vi.fn(),
    loadGlobalDramaAssets: vi.fn().mockResolvedValue(undefined),
    projects: [{ id: 'ep', name: '第 1 集', parentId: 'series', createdAt: 1, updatedAt: 1,
      episodeScript: '林夏在站台等列车。', episodeCreative: { targetDurationSec: 90 },
      settings: { defaultModels: { text: 'general/text' } } }, { id: 'series', name: '剧集', createdAt: 1, updatedAt: 1 }],
    nodes: [{ id: 'sheet', type: 'ai-shotlist', position: { x: 0, y: 0 }, data: {
      type: 'ai-shotlist', label: '表', prompt: '拆剧本', shotlistRows: [structuredClone(row)],
    } }],
  });
});

describe('本集与镜头行操作', () => {
  it('整表诊断只准备引用，单镜优化使用稳定 ID，正文与媒体路径不复制到草稿', () => {
    const before = structuredClone(useAppStore.getState().nodes);
    const whole = buildShotlistAssistantPrompt({ projectId: 'ep' }, 'sheet');
    expect(whole).toContain('@{sheet:表}');
    expect(whole).toContain('本次只做诊断');
    const single = buildShotlistAssistantPrompt({ projectId: 'ep' }, 'sheet', 'r1');
    expect(single).toContain('镜头标识："r1"');
    expect(single).toContain('只更新这一镜');
    expect(single).toContain('画面绑定');
    expect(whole + single).not.toMatch(/站台等待|列车来了|private-image-path/);
    expect(useAppStore.getState().nodes).toEqual(before);
    expect(mocks.generateText).not.toHaveBeenCalled();
  });

  it('跨项目、缺失镜头和空表不创建助手请求', () => {
    expect(() => buildShotlistAssistantPrompt({ projectId: 'other' }, 'sheet')).toThrow();
    expect(() => buildShotlistAssistantPrompt({ projectId: 'ep' }, 'sheet', 'missing')).toThrow('镜头已删除');
    useAppStore.getState().updateNodeDataTransient('sheet', { shotlistRows: [] });
    expect(() => buildShotlistAssistantPrompt({ projectId: 'ep' }, 'sheet')).toThrow('请先添加镜头');
  });
  it('创建本集快照与连接的分镜表，采用项目文本模型，一次历史且不调用模型', () => {
    const state = useAppStore.getState();
    const commit = vi.fn(state.commitToHistory);
    useAppStore.setState({ commitToHistory: commit });
    const result = createEpisodeShotlist({ projectId: 'ep', baseRevision: state.getCurrentRevision() }, 'ep');
    const current = useAppStore.getState();
    const source = current.nodes.find((node) => node.id === result.sourceNodeId)!;
    const sheet = current.nodes.find((node) => node.id === result.shotlistId)!;
    expect(sheet.data).toMatchObject({ nodeWidth: 1920, nodeHeight: 640 });
    expect(source.data.output).toBe('林夏在站台等列车。');
    expect(sheet.data.prompt).toContain(`@{${source.id}:`);
    expect(sheet.data.prompt).toContain('90 秒');
    expect(sheet.data.model).toBe('general/text');
    expect(current.edges).toContainEqual(expect.objectContaining({ source: source.id, target: sheet.id }));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(mocks.generateText).not.toHaveBeenCalled();
  });

  it('拒绝跨项目、空正文和旧 revision 创建，失败不落节点', () => {
    expect(() => createEpisodeShotlist({ projectId: 'other' }, 'ep')).toThrow();
    expect(() => createEpisodeShotlist({ projectId: 'ep', baseRevision: -1 }, 'ep')).toThrow();
    useAppStore.setState({ projects: useAppStore.getState().projects.map((project) => ({ ...project, episodeScript: '' })) });
    expect(() => createEpisodeShotlist({ projectId: 'ep' }, 'ep')).toThrow('正文');
    expect(useAppStore.getState().nodes).toHaveLength(1);
  });

  it('本集有效绑定进入真实引用，失效与未绑定只保留文字，不为资产新增连线', () => {
    const state = useAppStore.getState();
    const character = { id: 'char-real', kind: 'character' as const, name: '林夏（正式）', key: '林夏',
      summary: '主角', identity: '乘客', visualNotes: '', importance: 'main' as const,
      confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual' as const };
    const base = { summary: '本集说明', visualNotes: '', notes: '雨衣', createdAt: 1, updatedAt: 1 };
    const scene = { ...character, id: 'scene-real', kind: 'scene' as const, name: '站台（正式）' };
    useAppStore.setState({
      dramaAssets: { version: 2, characters: [character], props: [], scenes: [scene] },
      projects: state.projects.map((project) => ({ ...project, episodeAssetRoster: {
        version: 1, revision: 1,
        characters: [{ ...base, id: 'entry-1', kind: 'character', name: '林夏', boundDramaAssetId: 'char-real' }],
        props: [{ ...base, id: 'entry-2', kind: 'prop', name: '手提箱', boundDramaAssetId: 'missing-prop' },
          { ...base, id: 'entry-3', kind: 'prop', name: '票根', notes: '@drama{forged:伪造引用}' }],
        scenes: [{ ...base, id: 'scene-entry', kind: 'scene', name: '站台', boundDramaAssetId: 'scene-real' },
          { ...base, id: 'missing-scene-entry', kind: 'scene', name: '旧车站', boundDramaAssetId: 'missing-scene' }],
      } })),
    });
    const previousEdges = useAppStore.getState().edges.length;
    const { shotlistId, sourceNodeId } = createEpisodeShotlist({ projectId: 'ep' }, 'ep');
    const current = useAppStore.getState();
    const prompt = current.nodes.find((node) => node.id === shotlistId)!.data.prompt!;
    expect(prompt).toContain('@drama{char-real:林夏（正式）}');
    expect(prompt).toContain('本集场景：@drama{scene-real:站台（正式）}');
    expect(prompt).toContain('旧车站');
    expect(prompt).toContain('手提箱');
    expect(prompt).toContain('票根');
    expect(prompt).toContain('雨衣');
    expect(prompt).not.toContain('@drama{missing-prop');
    expect(prompt).not.toContain('@drama{missing-scene');
    expect(prompt).not.toContain('@drama{forged');
    expect(current.edges).toHaveLength(previousEdges + 1);
    expect(current.edges.at(-1)).toMatchObject({ source: sourceNodeId, target: shotlistId });
    expect(mocks.generateText).not.toHaveBeenCalled();
  });

  it('局部更新保留台词、时长、稳定 ID 与画面，追加由应用生成 ID', () => {
    updateShotlistRows({ projectId: 'ep' }, 'sheet', 'update', [{ id: 'r1', camera: '缓慢推近' }]);
    const result = updateShotlistRows({ projectId: 'ep' }, 'sheet', 'append', [{ shotNo: '2', content: '列车进站' }]);
    expect(result[0]).toEqual({ ...row, camera: '缓慢推近' });
    expect(result[1]).toMatchObject({ shotNo: '2', content: '列车进站', frame: null });
    expect(result[1].id).not.toBe('r1');
  });

  it('一批存在无效行时整批拒绝，不先写有效行', () => {
    expect(() => updateShotlistRows({ projectId: 'ep' }, 'sheet', 'update', [
      { id: 'r1', content: '不应落地' }, { id: 'missing', camera: '固定' },
    ])).toThrow();
    expect(useAppStore.getState().nodes[0].data.shotlistRows?.[0]).toEqual(row);
    expect(() => updateShotlistRows({ projectId: 'ep' }, 'sheet', 'update', [{ id: 'r1', duration: -1 }])).toThrow();
    expect(() => updateShotlistRows({ projectId: 'ep' }, 'sheet', 'append', [{ id: 'forged', content: 'x' }])).toThrow();
  });

  it('分镜表文本模型继承不影响图片默认配置', () => {
    const data = applyProjectDefaultsToNodeData({ type: 'ai-shotlist', label: '分镜' }, { defaultModels: { text: 'general/text', image: 'general/image' } });
    expect(data.model).toBe('general/text');
  });
});

describe('共享分镜生成', () => {
  it('模型多写的列不进入分镜或视频草稿，镜头绑定和既有摄影仍接续', async () => {
    const previous = { ...row, video: { kind: 'video' as const, nodeId: 'video-1' }, cinematography: { lensId: 'cooke-s4' } };
    useAppStore.setState(({ nodes }) => ({ nodes: [...nodes, {
      id: 'image-1', type: 'source-image', position: { x: 0, y: 0 },
      data: { type: 'source-image', label: '站台参考', imageUrl: 'data:image/png;base64,AA==' },
    }, {
      id: 'video-1', type: 'source-video', position: { x: 0, y: 0 },
      data: { type: 'source-video', label: '既有视频', videoUrl: 'blob:existing' },
    }] }));
    useAppStore.getState().updateNodeDataTransient('sheet', { shotlistColumns: ['audio', 'note'], shotlistRows: [previous] });
    mocks.generateText.mockResolvedValue(JSON.stringify({ shots: [{
      shotNo: '1', shotSize: '全景', content: '列车进站', duration: 3.5, audio: '风声', note: '拍摄记号',
      dialogue: '不该出现的台词', camera: '不该出现的运镜', transition: '闪白', cinematography: 'natural',
    }] }));
    const [next] = await generateShotlistRows('sheet', '拆剧本', 'model', 'provider');
    expect(next).toMatchObject({
      id: row.id, frame: previous.frame, video: previous.video, cinematography: previous.cinematography,
      shotNo: '1', content: '列车进站', shotSize: '全景', duration: 3.5, audio: '风声', note: '拍摄记号',
      dialogue: '', camera: '', transition: '',
    });
    const { nodes } = useAppStore.getState();
    expect(nodes[0].data.shotlistRows).toEqual([next]);
    const { prompt } = buildShotlistVideoDraft('sheet', next.id, nodes);
    expect(prompt).toContain('风声');
    expect(prompt).toContain('拍摄记号');
    expect(prompt).toContain('@{image-1:站台参考}');
    expect(prompt).not.toContain('不该出现');
  });

  it('解析真实镜头行并接续旧画面', async () => {
    mocks.generateText.mockResolvedValue('{"shots":[{"shotNo":"1","content":"新的画面"},{"shotNo":"2","content":"列车"}]}');
    const result = await generateShotlistRows('sheet', '拆剧本', 'model', 'provider');
    expect(result).toHaveLength(2);
    expect(result[0].frame).toEqual(row.frame);
    expect(useAppStore.getState().nodes[0].data.shotlistRows).toEqual(result);
    expect(mocks.generateText.mock.calls[0][0].prompt).toContain('"shots"');
  });

  it.each(['project', 'revision', 'row', 'delete'] as const)('生成期间 %s 变化则不覆盖', async (change) => {
    let resolve!: (value: string) => void;
    mocks.generateText.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
    const pending = generateShotlistRows('sheet', '拆剧本', 'model', 'provider');
    if (change === 'project') useAppStore.setState({ currentProjectId: 'other' });
    if (change === 'revision') useAppStore.getState().incrementRevision();
    if (change === 'row') useAppStore.getState().updateNodeDataTransient('sheet', { shotlistRows: [{ ...row, dialogue: '用户修改' }] });
    if (change === 'delete') useAppStore.setState({ nodes: [] });
    resolve('{"shots":[{"content":"旧结果"}]}');
    await expect(pending).rejects.toThrow('变化');
    expect(useAppStore.getState().recordOutputHistory).not.toHaveBeenCalled();
    if (change === 'row') expect(useAppStore.getState().nodes[0].data.shotlistRows?.[0].dialogue).toBe('用户修改');
  });

  it('非结构化响应不清空已有镜头', async () => {
    mocks.generateText.mockResolvedValue('模型未返回镜头');
    await expect(generateShotlistRows('sheet', '拆剧本', 'm', 'p')).rejects.toThrow();
    expect(useAppStore.getState().nodes[0].data.shotlistRows?.[0]).toEqual(row);
  });
});

describe('工作台生成本集分镜的摄影', () => {
  const fromDialog = { fromNodeDialog: true };

  function createWorkbenchSheet() {
    return createEpisodeShotlist({ projectId: 'ep' }, 'ep', { fromScriptWorkbench: true }).shotlistId;
  }

  it('由资产库匹配内容和台词，在内容列引用已绑定或唯一资产', async () => {
    const nonce = process.env.SHOTLIST_VERIFY_NONCE;
    const sceneName = nonce ? `夜间站台${nonce}` : '夜间站台';
    const base = { key: 'ref', summary: '', visualNotes: '', importance: 'main' as const, confirmed: true,
      createdAt: 1, updatedAt: 1, source: 'manual' as const };
    const character = { ...base, id: 'character', kind: 'character' as const, name: '林夏', identity: '', aliases: ['小林'] };
    const prop = { ...base, id: 'local-prop', kind: 'prop' as const, name: '徽章' };
    useAppStore.setState((state) => ({
      dramaAssets: { version: 2, characters: [character], scenes: [], props: [prop, { ...prop, id: 'box', name: '手提箱' }] },
      globalCharacters: [{ ...character, id: 'same-name-character' }],
      globalScenes: [{ ...base, id: 'platform', kind: 'scene', name: sceneName }],
      globalProps: [{ ...prop, id: 'remote-prop' }],
      projects: state.projects.map((project) => project.id === 'ep' ? { ...project, episodeAssetRoster: {
        version: 1, revision: 1, props: [], characters: [{ id: 'binding', name: '林夏', kind: 'character', notes: '',
          summary: '', visualNotes: '', createdAt: 1, updatedAt: 1, boundDramaAssetId: character.id }],
      } } : project),
    }));
    const sheetId = createWorkbenchSheet();
    const sheetPrompt = useAppStore.getState().nodes.find((node) => node.id === sheetId)?.data.prompt ?? '';
    const dialogue = '小林：我拿到了徽章。';
    mocks.generateText.mockResolvedValue(JSON.stringify({ shots: [
      { content: `列车停在${sceneName}，镜头扫过 @drama{fake:手提箱}。`, dialogue },
      { content: '夜色中，@drama{character:林夏}走近。', dialogue: '小林：是我。' },
      { content: '@drama{local-prop:徽章}在桌上。@drama{fabricated:}', dialogue: '@drama{fabricated:无人}：回来吧。' },
    ] }));

    const rows = await generateShotlistRows(sheetId, sheetPrompt, 'model', 'provider', undefined, fromDialog);
    expect(rows[0].dialogue).toBe(dialogue);
    expect(rows[0].content).toBe(`列车停在${sceneName}，镜头扫过 手提箱。\n@drama{global/platform:${sceneName}} @drama{box:手提箱} @drama{character:林夏}`);
    expect(rows[1].content).toBe('夜色中，@drama{character:林夏}走近。');
    expect(rows[2].content).toBe('徽章在桌上。');
    expect(rows[2].dialogue).toBe('无人：回来吧。');
    if (nonce) console.info('已保存的逐镜资产引用', rows[0].content);
  });

  it('105 镜保存已知摄影方案，创建视频仍通过手动镜头制作准备', async () => {
    const sheetId = createWorkbenchSheet();
    const before = useAppStore.getState();
    const shots = Array.from({ length: 105 }, (_, index) => ({
      shotNo: String(index + 1), camera: '缓推', content: `站台镜头 ${index + 1}`, duration: 5,
      cinematography: ['macro', 'unknown-preset', null][index % 3],
    }));
    mocks.generateText.mockResolvedValue(JSON.stringify({ shots }));

    const rows = await generateShotlistRows(sheetId, '拆剧本', 'model', 'provider', undefined, fromDialog);
    expect(rows).toHaveLength(105);
    expect(mocks.generateText.mock.calls[0][0].prompt).toContain('cinematography');
    expect(rows[0]).toMatchObject({ camera: '缓推', cinematography: { effectId: 'macro', focalLengthMm: 24 } });
    expect(rows[1].cinematography).toBeUndefined();
    expect(rows[2].cinematography).toBeUndefined();
    const after = useAppStore.getState();
    expect(after.nodes.map((node) => node.id)).toEqual(before.nodes.map((node) => node.id));
    expect(after.edges).toEqual(before.edges);
    expect(after.nodes.find((node) => node.id === sheetId)?.data.shotlistRows).toEqual(rows);

    const [manual] = prepareShotlistProduction({ projectId: 'ep' }, sheetId, [rows[0].id], 'video');
    const current = useAppStore.getState();
    const video = current.nodes.find((node) => node.id === manual.nodeId);
    expect(video?.data).toMatchObject({ type: 'ai-video', status: 'idle', seedanceDuration: 5 });
    expect(video?.data.prompt).toContain(buildShotlistRowMentionId(sheetId, rows[0].id));
    expect(current.edges).toContainEqual(expect.objectContaining({ source: sheetId, target: manual.nodeId }));
  });

  it('保留人工摄影与引用，新增镜头继承已设定的整表摄影', async () => {
    const sheetId = createWorkbenchSheet();
    const previous = { ...row, cinematography: { cameraId: null, focalLengthMm: 50 } };
    useAppStore.getState().updateNodeDataTransient(sheetId, {
      shotlistRows: [previous], shotlistCinematography: { cameraId: 'arri-alexa-35' },
    });
    mocks.generateText.mockResolvedValue(JSON.stringify({ shots: [
      { shotNo: '1', content: '站台特写', cinematography: 'macro' },
      { shotNo: '2', content: '站台全景', cinematography: 'clean' },
    ] }));

    const rows = await generateShotlistRows(sheetId, '拆剧本', 'model', 'provider', undefined, fromDialog);
    expect(rows[0]).toMatchObject({ id: previous.id, frame: previous.frame, cinematography: previous.cinematography });
    expect(rows[1].cinematography).toBeUndefined();
    expect(mocks.generateText.mock.calls[0][0].prompt).not.toContain('cinematography');
  });

  it('重生成保留已有镜头身份，并补充尚未设置的摄影', async () => {
    const sheetId = createWorkbenchSheet();
    const previous = { ...row, cinematography: { focalLengthMm: null } };
    useAppStore.getState().updateNodeDataTransient(sheetId, {
      shotlistRows: [previous, { id: 'r2', shotNo: '2', content: '站台全景', duration: 3 }],
    });
    mocks.generateText.mockResolvedValue(JSON.stringify({ shots: [
      { shotNo: '1', content: '站台微距', cinematography: 'macro' },
      { shotNo: '2', content: '站台全景', cinematography: 'clean' },
    ] }));

    const rows = await generateShotlistRows(sheetId, '拆剧本', 'model', 'provider', undefined, fromDialog);
    expect(rows[0]).toMatchObject({ id: previous.id, frame: previous.frame, cinematography: previous.cinematography });
    expect(rows[1]).toMatchObject({ id: 'r2', cinematography: { effectId: 'clean' } });
  });

  it.each(['plain table', 'tool call', 'hidden column'] as const)('%s 沿用原分镜结果', async (entry) => {
    const sheetId = entry === 'plain table' ? 'sheet' : createWorkbenchSheet();
    if (entry === 'hidden column') useAppStore.getState().updateNodeDataTransient(sheetId, { shotlistColumns: ['content'] });
    mocks.generateText.mockResolvedValue('{"shots":[{"content":"站台","cinematography":"macro"}]}');
    const rows = await generateShotlistRows(
      sheetId, '拆剧本', 'model', 'provider', undefined, entry === 'tool call' ? undefined : fromDialog,
    );
    expect(rows[0].cinematography).toBeUndefined();
    expect(mocks.generateText.mock.calls[0][0].prompt).not.toContain('cinematography');
    expect(useAppStore.getState().nodes.some((node) => node.type === 'ai-video')).toBe(false);
  });

  it.each(['invalid', 'cancel', 'project', 'photography'] as const)('%s 变化不写入本次分镜结果', async (change) => {
    const sheetId = createWorkbenchSheet();
    let finish!: (value: string) => void;
    mocks.generateText.mockReturnValue(new Promise<string>((resolve) => { finish = resolve; }));
    const controller = new AbortController();
    const pending = generateShotlistRows(sheetId, '拆剧本', 'model', 'provider', controller.signal, fromDialog);
    if (change === 'cancel') controller.abort();
    if (change === 'project') useAppStore.setState({ currentProjectId: 'other' });
    if (change === 'photography') useAppStore.getState().updateNodeDataTransient(sheetId, {
      shotlistCinematography: { cameraId: 'arri-alexa-35' },
    });
    const beforeResolution = useAppStore.getState();
    finish(change === 'invalid' ? '模型未返回镜头' : '{"shots":[{"content":"站台","cinematography":"macro"}]}');
    await expect(pending).rejects.toThrow();
    const after = useAppStore.getState();
    expect(after.nodes).toBe(beforeResolution.nodes);
    expect(after.edges).toBe(beforeResolution.edges);
  });
});
