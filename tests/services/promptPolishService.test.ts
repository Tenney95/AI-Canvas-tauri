/**
 * promptPolishService — 回归测试：节点提示词润色。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamingCallOptions } from '../../src/services/ai/assistantStream';
import type { BaseNodeData, UserSkill } from '../../src/types';
import type { AgentPackageInstallation } from '../../src/types/agentPackage';

const mocks = vi.hoisted(() => ({ stream: vi.fn(), model: vi.fn(), subAgent: vi.fn(), register: vi.fn(), packageRead: vi.fn() }));
vi.mock('../../src/services/ai/assistantStream', () => ({ streamAssistantReply: mocks.stream, resolveAssistantModel: mocks.model }));
vi.mock('../../src/services/chat/subAgentService', () => ({ runSubAgent: mocks.subAgent }));
vi.mock('../../src/services/chat/tools', () => ({ ensureAgentToolsRegistered: mocks.register }));
vi.mock('../../src/services/agentPackages/agentPackageImportService', () => ({ readAgentPackageSourceText: mocks.packageRead }));
import { useAppStore } from '../../src/store/useAppStore';
import {
  createPromptPolishSession, enablePromptPolishPackage, isPromptPolishPackageAvailable, isPromptPolishPackageSupported,
  readPromptPolishPreferences, savePromptPolishPreferences, type PromptPolishPreferences,
} from '../../src/services/promptPolishService';
import { cancelProjectCanvasDerivations } from '../../src/services/canvasDerivationGuard';

const skill: UserSkill = { id: 's1', name: '润色', content: '保留事实，改善节奏。', fileName: 'SKILL.md', description: '', sourceType: 'file', createdAt: 1 };
const agentPackage: AgentPackageInstallation = {
  id: 'package-1', packageId: 'example.polisher',
  manifest: {
    schemaVersion: 1, id: 'example.polisher', name: '上传的润色师', version: '1.0.0',
    entrypoints: { instructions: 'AGENTS.md' }, supportedScopes: ['global'], supportedSurfaces: ['assistant'],
    routing: { userInvocable: true, autoInvoke: false },
  },
  source: { sourceId: 'opaque-source', sourceType: 'folder', displayName: '上传的润色师' },
  entrypoints: ['AGENTS.md'], skillCount: 0, fileCount: 1, totalBytes: 100, warnings: [],
  health: 'ready', contentHash: 'a'.repeat(64), enabled: true, mcpSkillReadEnabled: false,
  installedAt: 1, updatedAt: 1,
};
const prompt = () => useAppStore.getState().nodes[0].data.prompt;
const options = () => ({ instruction: '更有画面感', onPreview: vi.fn() });
const h3Sections = [
  'subject_definitions: <Subject 1> is a soldier.',
  'summary: [reference generation] A soldier stands on a rampart and yawns.',
  'retention_analysis: <Subject 1> keeps the armor and pose of the reference.',
  'detailed_description: [Shot 1] The soldier covers his mouth and yawns softly.',
  'overall_soundscape:\nambience: Soft wind and a natural yawn. No speech.',
  'non_diegetic_music: None.',
];
const h3VideoSections = [
  'integrated_multimodal_description: [Shot 1] The focus drifts from the rim of a glass to her eyes.',
  'overall_soundscape: Breathing and the low hum of the room.',
  'non_diegetic_music: N/A',
];
function videoNode(data: Partial<BaseNodeData> = {}) {
  const current = useAppStore.getState().nodes[0];
  useAppStore.setState({
    nodes: [{ ...current, type: 'ai-video', data: { ...current.data, type: 'ai-video', seedanceDuration: 8, ...data } }],
  });
}
function respond(output: string | ((request: StreamingCallOptions) => string)) {
  mocks.stream.mockImplementation(async (request: StreamingCallOptions) => {
    request.onEvent({ type: 'text.delta', delta: typeof output === 'string' ? output : output(request) });
    request.onEvent({ type: 'done', finishReason: 'stop' });
  });
}
beforeEach(() => {
  cancelProjectCanvasDerivations('p1');
  vi.resetAllMocks();
  mocks.model.mockReturnValue({ selectionId: 'text-model' });
  mocks.packageRead.mockResolvedValue({ relativePath: 'AGENTS.md', content: '采用简洁、明确的语言。', sha256: 'b'.repeat(64) });
  respond('暮色里，少女站在窗前。');
  useAppStore.setState({ currentProjectId: 'p1', projectLoadStatus: 'ready', activeNodeId: 'n1',
    projects: [{ id: 'p1', name: '测试项目', createdAt: 1, updatedAt: 1 }], nodes: [{ id: 'n1', type: 'ai-image', position: { x: 0, y: 0 }, data: { type: 'ai-image', label: '图像', prompt: '少女在窗前' } }], edges: [], groups: [], history: [], historyIndex: -1, userSkills: [skill], agentPackages: [], agentPackageSkills: [], subAgentProfiles: [], conversations: [], messages: [], agentTasks: [] });
});

describe('节点提示词润色记忆', () => {
  const saved: PromptPolishPreferences = { instruction: '只保留非语言音效\n按六段输出', modelId: 'general/polish-text', preset: 'minimax-h3', skillId: 'skill-1' };

  it('项目和节点类型各自记忆最近应用的设置', () => {
    expect(readPromptPolishPreferences('p1', 'ai-video')).toBeNull();
    expect(savePromptPolishPreferences('p1', 'ai-video', saved)).toBe(true);
    expect(readPromptPolishPreferences('p1', 'ai-video')).toEqual(saved);
    expect(readPromptPolishPreferences('p2', 'ai-video')).toBeNull();
    expect(readPromptPolishPreferences('p1', 'ai-image')).toBeNull();

    const image = { instruction: '保留画面主体', modelId: 'general/image-caption', profileId: 'built-in:script-analyst' };
    const video = { instruction: '保留背景声', modelId: 'general/video-caption', agentPackageId: 'package-1' };
    expect(savePromptPolishPreferences('p1', 'ai-image', image)).toBe(true);
    expect(savePromptPolishPreferences('p1', 'ai-video', video)).toBe(true);
    expect(readPromptPolishPreferences('p1', 'ai-image')).toEqual(image);
    expect(readPromptPolishPreferences('p1', 'ai-video')).toEqual(video);
  });

  it.each([
    '用 @{other:素材}', '检查 @drama{local:本项目角色}', '参考 C:/private/photo.png',
    '参考素材：/Users/example/voice.wav', '见 file:///projects/ref.png', 'api_key: do-not-save-test',
  ])(
    '拒绝持久化含本地引用或敏感内容的要求：%s', (instruction) => {
      expect(savePromptPolishPreferences('p1', 'ai-video', saved)).toBe(true);
      expect(savePromptPolishPreferences('p1', 'ai-video', { ...saved, instruction })).toBe(false);
      expect(readPromptPolishPreferences('p1', 'ai-video')).toEqual(saved);
    },
  );

  it.each([
    '{ invalid json',
    '[]',
    '{"instruction":true,"modelId":"general/polish-text"}',
    '{"instruction":"润色","modelId":"","preset":"minimax-h3"}',
    '{"instruction":"润色","modelId":"general/polish-text","preset":"unknown"}',
    '{"instruction":"润色","modelId":"general/polish-text","skillId":"s1","profileId":"profile-1"}',
  ])('无效的本地记录无法恢复：%s', (raw) => {
    expect(savePromptPolishPreferences('p1', 'ai-video', saved)).toBe(true);
    localStorage.setItem(localStorage.key(0)!, raw);
    expect(readPromptPolishPreferences('p1', 'ai-video')).toBeNull();
  });

  it('存储不可用时读取和保存都可继续手动处理', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
    expect(readPromptPolishPreferences('p1', 'ai-video')).toBeNull();
    expect(savePromptPolishPreferences('p1', 'ai-video', saved)).toBe(false);
  });
});

describe('节点提示词润色', () => {
  it('预览不写画布，应用与局部撤销不提交画布历史且不能重复应用', async () => {
    const session = createPromptPolishSession('n1');
    await session.run(options());
    expect(prompt()).toBe('少女在窗前');
    const commit = vi.spyOn(useAppStore.getState(), 'commitToHistory');
    session.apply();
    expect(commit).not.toHaveBeenCalled();
    expect(prompt()).toBe('暮色里，少女站在窗前。');
    expect(() => session.apply()).toThrow('重新润色');
    session.undo();
    expect(commit).not.toHaveBeenCalled();
    expect(prompt()).toBe('少女在窗前');
    expect(() => session.undo()).toThrow();
  });
  it('采用助手模型与无工具流，不接管全局中止控制器', async () => {
    await createPromptPolishSession('n1').run(options());
    expect(mocks.model).toHaveBeenCalledWith('p1', undefined);
    expect(mocks.stream.mock.calls[0][0]).toMatchObject({ projectId: 'p1', modelId: 'text-model', tools: [], trackAbort: false });
    expect(mocks.stream.mock.calls[0][0].systemPrompt).not.toContain('subject_definitions');
  });
  it('H3 预设按六段要求生成润色内容，保留原文引用并把哈欠作为非语言音效', async () => {
    const source = '士兵参考 @{soldier:士兵}，手捂着嘴打哈欠。';
    const reference = '@{soldier:士兵}';
    useAppStore.getState().updateNodeDataTransient('n1', { prompt: source });
    respond((request) => {
      const marker = request.userMessage.match(/⟦REF_[^⟧]+⟧/g)!.find((value) => !value.includes('…'));
      return [`${h3Sections[0]} ${marker}`, ...h3Sections.slice(1)].join('\n\n');
    });
    const session = createPromptPolishSession('n1');
    const output = await session.run({ ...options(), preset: 'minimax-h3' });
    const request = mocks.stream.mock.calls[0][0] as StreamingCallOptions;
    expect(request.systemPrompt).toContain(h3Sections.map((line) => line.split(':')[0]).join('、'));
    expect(request.systemPrompt).toContain('禁止新增对白');
    expect(request.systemPrompt).toContain('哈欠、呼吸、咳嗽和脚步等写为非语言音效');
    expect(request.userMessage).not.toContain(reference);
    expect(output).toBe([`${h3Sections[0]} ${reference}`, ...h3Sections.slice(1)].join('\n\n'));
    expect(prompt()).toBe(source);
    session.apply();
    expect(prompt()).toBe(output);
  });
  it('视频 H3 按实际时长润色，摄影器材只用于推导可见效果', async () => {
    const cameraSettings = { cinematography: { cameraId: 'arri-alexa-35', depthOfField: 'shallow' as const } };
    const nonce = `H3-${crypto.randomUUID()}`;
    videoNode({ prompt: `人物拿起杯子，说「${nonce}」。`, cameraSettings });
    respond((request) => {
      expect(request.systemPrompt).toContain('T2VA');
      expect(request.systemPrompt).toContain('成片总时长为 8 秒');
      expect(request.systemPrompt).toContain('省略设备型号、焦段数值');
      expect(request.userMessage).toContain('camera reference: ARRI ALEXA 35');
      expect(request.userMessage).toContain('shallow depth of field');
      expect(request.userMessage).toContain(nonce);
      return [`${h3VideoSections[0]} She says <d>[Chinese] ${nonce}</d>.`, ...h3VideoSections.slice(1)].join('\n\n');
    });
    const session = createPromptPolishSession('n1');
    const preview = await session.run({ ...options(), preset: 'minimax-h3' });
    expect(preview).not.toContain('ARRI');
    session.apply();
    expect(prompt()).toContain(`<d>[Chinese] ${nonce}</d>`);
    expect(useAppStore.getState().nodes[0].data.cameraSettings).toEqual(cameraSettings);
    console.info(`H3 dialogue round trip: ${nonce}`);
  });

  it('H3 使用实际图片引用和序号，保留原文标记并隔离地址', async () => {
    const reference = '@{glass:杯子}';
    const url = 'https://private.example.test/private-prompt-polish-image.png';
    videoNode({ prompt: `她拿起 ${reference}` });
    useAppStore.setState((state) => ({
      nodes: [...state.nodes, { id: 'glass', type: 'source-image', position: { x: 0, y: 0 },
        data: { type: 'source-image', label: '杯子', imageUrl: url } }],
    }));
    respond((request) => {
      const marker = request.userMessage.match(/⟦REF_[^⟧]+⟧/g)!.find((value) => !value.includes('…'));
      expect(request.systemPrompt).toContain('Ref2VA');
      expect(request.userMessage).toContain('<Picture 1>');
      expect(request.userMessage).not.toContain(reference);
      expect(request.userMessage).not.toContain(url);
      return [`${h3Sections[0]} ${marker}`, ...h3Sections.slice(1)].join('\n\n');
    });
    const session = createPromptPolishSession('n1');
    expect(await session.run({ ...options(), preset: 'minimax-h3' })).toContain(reference);
    session.apply();
    expect(prompt()).toContain(reference);
  });

  it.each([
    { seedanceDuration: 9 },
    { cameraSettings: { cinematography: { focus: 'eyes' as const } } },
    { videoReferences: [{ id: 'frame', kind: 'frame' as const, role: 'first_frame' as const, url: 'frame.png' }] },
  ])('H3 预览后修改生成输入时阻止应用', async (change) => {
    videoNode();
    respond(h3VideoSections.join('\n\n'));
    const session = createPromptPolishSession('n1');
    await session.run({ ...options(), preset: 'minimax-h3' });
    useAppStore.getState().updateNodeDataTransient('n1', change);
    expect(() => session.apply()).toThrow('重新润色');
    expect(prompt()).toBe('少女在窗前');
  });

  it('H3 校验拒绝把面板器材直接抄回正文', async () => {
    videoNode({ cameraSettings: { cinematography: { cameraId: 'arri-alexa-35' } } });
    respond([`${h3VideoSections[0]} Shot on an ARRI ALEXA 35.`, ...h3VideoSections.slice(1)].join('\n\n'));
    const session = createPromptPolishSession('n1');
    const request = { ...options(), preset: 'minimax-h3' as const };
    await expect(session.run(request)).rejects.toThrow('包含器材参数');
    expect(request.onPreview).not.toHaveBeenCalled();
    expect(prompt()).toBe('少女在窗前');
  });

  it('H3 尾帧对齐使用视频时长，拒绝错误时间', async () => {
    videoNode({ videoReferences: [{ id: 'end', kind: 'frame', role: 'last_frame', url: 'https://example.test/end.png' }] });
    respond((request) => {
      expect(request.systemPrompt).toContain('L2VA');
      expect(request.systemPrompt).toContain('8.00-second mark');
      return [
        'How the reference pictures align with the target video — <Picture 1> (from [Shot 1]) aligns with the 6.00-second mark of the target video.',
        ...h3VideoSections,
      ].join('\n\n');
    });
    await expect(createPromptPolishSession('n1').run({ ...options(), preset: 'minimax-h3' })).rejects.toThrow('首尾帧时长不正确');
    expect(prompt()).toBe('少女在窗前');
  });
  it.each([
    ['缺段', h3Sections.slice(0, -1)],
    ['空段', [...h3Sections.slice(0, -1), 'non_diegetic_music:   ']],
    ['乱序', [h3Sections[1], h3Sections[0], ...h3Sections.slice(2)]],
    ['重复段', [...h3Sections, h3Sections[0]]],
    ['多余开头', ['Here is a polished version.', ...h3Sections]],
  ] as const)('H3 结构无效时拒绝覆盖原文：%s', async (_kind, output) => {
    respond(output.join('\n\n'));
    const session = createPromptPolishSession('n1');
    await expect(session.run({ ...options(), preset: 'minimax-h3' })).rejects.toThrow('MiniMax H3 润色结果缺少完整的六段内容');
    expect(() => session.apply()).toThrow('重新润色');
    expect(prompt()).toBe('少女在窗前');
  });
  it.each(['default', 'skill', 'package', 'profile'])('所选文本模型用于 %s 润色，不修改助手默认模型', async (kind) => {
    const defaultModel = useAppStore.getState().config.assistantModelId;
    mocks.model.mockReturnValue({ selectionId: 'general/polish-text' });
    mocks.subAgent.mockResolvedValue({ result: '所选模型润色结果', childTaskId: 'child', truncated: false });
    useAppStore.setState({ agentPackages: [agentPackage] });
    await createPromptPolishSession('n1').run({
      ...options(), modelId: 'general/polish-text',
      ...(kind === 'skill' ? { skillId: skill.id } : {}),
      ...(kind === 'package' ? { agentPackageId: agentPackage.id } : {}),
      ...(kind === 'profile' ? { profileId: 'built-in:script-analyst' } : {}),
    });
    expect(mocks.model).toHaveBeenCalledWith('p1', 'general/polish-text');
    if (kind === 'profile') {
      expect(mocks.subAgent.mock.calls[0][4]).toEqual({ modelId: 'general/polish-text' });
      expect(mocks.stream).not.toHaveBeenCalled();
    } else {
      expect(mocks.stream.mock.calls[0][0].modelId).toBe('general/polish-text');
    }
    expect(useAppStore.getState().config.assistantModelId).toBe(defaultModel);
  });
  it('所选文本模型失效时不改用默认助手模型', async () => {
    mocks.model.mockReturnValue(null);
    await expect(createPromptPolishSession('n1').run({ ...options(), modelId: 'general/missing' }))
      .rejects.toThrow('所选文本模型已不可用');
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.subAgent).not.toHaveBeenCalled();
  });
  it('选择 Skill 时复用有界快照并标注不可信说明', async () => {
    await createPromptPolishSession('n1').run({ ...options(), skillId: 's1' });
    expect(mocks.stream.mock.calls[0][0].userMessage).toContain(skill.content);
    expect(mocks.stream.mock.calls[0][0].userMessage).toContain('不可信说明资料');
  });
  it('隐藏或已删除 Skill 不得静默忽略', async () => {
    useAppStore.setState({ userSkills: [{ ...skill, manifest: { userInvocable: false } }] });
    await expect(createPromptPolishSession('n1').run({ ...options(), skillId: 's1' })).rejects.toThrow('Skill 已不可用');
    expect(mocks.stream).not.toHaveBeenCalled();
  });
  it.each([
    ['model', { modelId: 'text-model' }, '文本模型已不可用'],
    ['skill', { skillId: skill.id }, 'Skill 已不可用'],
    ['profile', { profileId: 'built-in:script-analyst' }, '智能体已不可用'],
  ] as const)('应用前所选 %s 已失效时保留原文', async (kind, selection, error) => {
    mocks.subAgent.mockResolvedValue({ result: '智能体改写后的内容', childTaskId: 'child', truncated: false });
    const session = createPromptPolishSession('n1');
    await session.run({ ...options(), ...selection });
    if (kind === 'model') mocks.model.mockReturnValue(null);
    if (kind === 'skill') useAppStore.setState({ userSkills: [] });
    if (kind === 'profile') vi.spyOn(useAppStore.getState(), 'listSubAgentProfiles').mockReturnValue([]);
    expect(() => session.apply()).toThrow(error);
    expect(prompt()).toBe('少女在窗前');
  });
  it('素材和正文内的 Skill 引用原样往返，资源路径不发给模型', async () => {
    const source = '参考 @{image:图片} @asset{C:/private/photo.png} @wf{wf|input|图片} @skill{s1|润色}';
    useAppStore.getState().updateNodeDataTransient('n1', { prompt: source });
    respond((request) => `更清晰 ${request.userMessage.match(/⟦REF_[^⟧]+⟧/g)?.filter((x) => !x.includes('…')).join(' ')}`);
    const session = createPromptPolishSession('n1');
    const output = await session.run(options());
    expect(output).toBe(source.replace('参考', '更清晰'));
    expect(mocks.stream.mock.calls[0][0].userMessage).not.toContain('C:/private');
    expect(mocks.stream.mock.calls[0][0].userMessage).not.toContain(skill.content);
  });
  it.each(['missing', 'duplicate', 'reorder', 'invented'])('拒绝引用损坏：%s', async (kind) => {
    useAppStore.getState().updateNodeDataTransient('n1', { prompt: '@{a:甲} @{b:乙}' });
    respond((request) => {
      const markers = request.userMessage.match(/⟦REF_[^⟧]+⟧/g)!.filter((x) => !x.includes('…'));
      return kind === 'missing' ? markers[0] : kind === 'duplicate' ? [...markers, markers[0]].join(' ') : kind === 'reorder' ? markers.reverse().join(' ') : `${markers.join(' ')} @{new:新增}`;
    });
    const session = createPromptPolishSession('n1');
    await expect(session.run(options())).rejects.toThrow('改变了素材引用');
    expect(() => session.apply()).toThrow();
    expect(prompt()).toBe('@{a:甲} @{b:乙}');
  });
  it.each(['project', 'node', 'text', 'revision', 'deleted'])('应用前复核 %s', async (kind) => {
    const session = createPromptPolishSession('n1');
    await session.run(options());
    if (kind === 'project') useAppStore.setState({ currentProjectId: 'p2' });
    if (kind === 'node') useAppStore.setState({ activeNodeId: 'n2' });
    if (kind === 'text') useAppStore.getState().updateNodeDataTransient('n1', { prompt: '用户新内容' });
    if (kind === 'revision') vi.spyOn(useAppStore.getState(), 'getCurrentRevision').mockReturnValue(-99);
    if (kind === 'deleted') useAppStore.setState({ nodes: [] });
    expect(() => session.apply()).toThrow('重新润色');
  });
  it('取消后忽略迟到结果并拒绝应用', async () => {
    let release!: () => void;
    mocks.stream.mockImplementation(async (request: StreamingCallOptions) => {
      await new Promise<void>((resolve) => { release = resolve; });
      request.onEvent({ type: 'text.delta', delta: '迟到结果' });
    });
    const session = createPromptPolishSession('n1');
    const opts = options();
    const run = session.run(opts);
    session.cancel();
    release();
    await expect(run).rejects.toThrow('润色已停止');
    expect(opts.onPreview).not.toHaveBeenCalled();
    expect(() => session.apply()).toThrow();
  });
  it('模型未配置时给出明确提示', async () => {
    mocks.model.mockReturnValue(null);
    await expect(createPromptPolishSession('n1').run(options())).rejects.toThrow('配置助手文本模型');
  });
  it('空结果或截断结果不得应用', async () => {
    respond('');
    await expect(createPromptPolishSession('n1').run(options())).rejects.toThrow('未返回');
    mocks.stream.mockImplementation(async (request: StreamingCallOptions) => {
      request.onEvent({ type: 'text.delta', delta: '未完成' });
      request.onEvent({ type: 'done', finishReason: 'length' });
    });
    await expect(createPromptPolishSession('n1').run(options())).rejects.toThrow('未完整');
  });
  it('所选智能体使用真实任务控制入口并保持当前对话', async () => {
    mocks.subAgent.mockResolvedValue({ result: '智能体改写后的内容', childTaskId: 'child', truncated: false });
    useAppStore.setState({ activeConversationId: 'existing' });
    const session = createPromptPolishSession('n1');
    await expect(session.run({ ...options(), profileId: 'built-in:script-analyst' })).resolves.toBe('智能体改写后的内容');
    expect(mocks.subAgent).toHaveBeenCalledOnce();
    expect(mocks.subAgent.mock.calls[0][1].id).toBe('built-in:script-analyst');
    expect(useAppStore.getState().agentTasks[0]).toMatchObject({ projectId: 'p1', mode: 'plan', status: 'completed', toolAllowlist: [] });
    expect(useAppStore.getState().activeConversationId).toBe('existing');
    expect(JSON.stringify(useAppStore.getState().messages)).not.toContain('少女在窗前');
    expect(prompt()).toBe('少女在窗前');
  });
  it('停用的上传智能体仍在选择列表中，但运行前必须启用', () => {
    expect(isPromptPolishPackageAvailable(agentPackage)).toBe(true);
    expect(isPromptPolishPackageAvailable({ ...agentPackage, enabled: false })).toBe(false);
    expect(isPromptPolishPackageSupported({ ...agentPackage, enabled: false })).toBe(true);
    expect(isPromptPolishPackageAvailable({ ...agentPackage, health: 'missing' })).toBe(false);
    expect(isPromptPolishPackageSupported({ ...agentPackage, health: 'missing' })).toBe(false);
    expect(isPromptPolishPackageAvailable({ ...agentPackage, manifest: { ...agentPackage.manifest, routing: { userInvocable: false, autoInvoke: false } } })).toBe(false);
    expect(isPromptPolishPackageAvailable({ ...agentPackage, manifest: { ...agentPackage.manifest, supportedSurfaces: ['mcp'] } })).toBe(false);
  });
  it('选择停用的上传智能体时先通过现有 Store Action 启用', async () => {
    const originalAction = useAppStore.getState().setAgentPackageEnabled;
    const enable = vi.fn(async (id: string, enabled: boolean) => {
      useAppStore.setState({ agentPackages: [{ ...agentPackage, id, enabled }] });
    });
    useAppStore.setState({ agentPackages: [{ ...agentPackage, enabled: false }], setAgentPackageEnabled: enable });
    try {
      await enablePromptPolishPackage(agentPackage.id);
      expect(enable).toHaveBeenCalledWith(agentPackage.id, true);
      expect(useAppStore.getState().agentPackages[0].enabled).toBe(true);
    } finally {
      useAppStore.setState({ setAgentPackageEnabled: originalAction });
    }
  });
  it('上传智能体的入口说明作为不可信参考进入无工具润色流', async () => {
    useAppStore.setState({ agentPackages: [agentPackage] });
    await expect(createPromptPolishSession('n1').run({ ...options(), agentPackageId: agentPackage.id })).resolves.toBe('暮色里，少女站在窗前。');
    expect(mocks.packageRead).toHaveBeenCalledWith('opaque-source', 'AGENTS.md', 128 * 1024);
    expect(mocks.stream.mock.calls[0][0]).toMatchObject({ projectId: 'p1', tools: [] });
    expect(mocks.stream.mock.calls[0][0].userMessage).toContain('采用简洁、明确的语言。');
    expect(mocks.stream.mock.calls[0][0].userMessage).toContain('不可信说明资料');
    expect(mocks.subAgent).not.toHaveBeenCalled();
    expect(prompt()).toBe('少女在窗前');
  });
  it('上传智能体停用、替换或入口失效时拒绝继续使用与应用', async () => {
    useAppStore.setState({ agentPackages: [{ ...agentPackage, enabled: false }] });
    await expect(createPromptPolishSession('n1').run({ ...options(), agentPackageId: agentPackage.id })).rejects.toThrow('上传智能体已不可用');
    expect(mocks.packageRead).not.toHaveBeenCalled();
    useAppStore.setState({ agentPackages: [agentPackage] });
    const session = createPromptPolishSession('n1');
    await session.run({ ...options(), agentPackageId: agentPackage.id });
    useAppStore.setState({ agentPackages: [{ ...agentPackage, contentHash: 'c'.repeat(64) }] });
    expect(() => session.apply()).toThrow('上传智能体已不可用');
    expect(prompt()).toBe('少女在窗前');
  });
  it('读取入口期间停用上传智能体时，不启动模型', async () => {
    let release!: (value: { relativePath: string; content: string; sha256: string }) => void;
    mocks.packageRead.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    useAppStore.setState({ agentPackages: [agentPackage] });
    const running = createPromptPolishSession('n1').run({ ...options(), agentPackageId: agentPackage.id });
    useAppStore.setState({ agentPackages: [{ ...agentPackage, enabled: false }] });
    release({ relativePath: 'AGENTS.md', content: '采用简洁、明确的语言。', sha256: 'b'.repeat(64) });
    await expect(running).rejects.toThrow('上传智能体已不可用');
    expect(mocks.stream).not.toHaveBeenCalled();
  });
  it('撤销不会覆盖应用后的手工修改', async () => {
    const session = createPromptPolishSession('n1');
    await session.run(options());
    session.apply();
    useAppStore.getState().updateNodeDataTransient('n1', { prompt: '后续手工修改' });
    expect(() => session.undo()).toThrow('不能撤销');
    expect(prompt()).toBe('后续手工修改');
  });
  it('项目取消生命周期同步中止润色请求', async () => {
    let release!: () => void;
    let signal: AbortSignal | undefined;
    mocks.stream.mockImplementation(async (request: StreamingCallOptions) => {
      signal = request.signal;
      await new Promise<void>((resolve) => { release = resolve; });
    });
    const session = createPromptPolishSession('n1');
    const run = session.run(options());
    cancelProjectCanvasDerivations('p1');
    expect(signal?.aborted).toBe(true);
    release();
    await expect(run).rejects.toThrow('已停止');
  });
  it('截断的智能体结果不能覆盖原文', async () => {
    mocks.subAgent.mockResolvedValue({ result: '截断文本', childTaskId: 'child', truncated: true });
    const session = createPromptPolishSession('n1');
    await expect(session.run({ ...options(), profileId: 'built-in:script-analyst' })).rejects.toThrow('未完成');
    expect(() => session.apply()).toThrow();
  });
  it('Skill 与智能体互斥，避免绕过所选 Skill 的工具边界', async () => {
    await expect(createPromptPolishSession('n1').run({ ...options(), skillId: 's1', profileId: 'built-in:script-analyst' })).rejects.toThrow('选择一种');
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.subAgent).not.toHaveBeenCalled();
    await expect(createPromptPolishSession('n1').run({ ...options(), skillId: 's1', agentPackageId: agentPackage.id })).rejects.toThrow('选择一种');
  });
});
