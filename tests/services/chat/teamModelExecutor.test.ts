import { beforeEach, describe, expect, it, vi } from 'vitest';
const provider = vi.hoisted(() => ({ stream: vi.fn(), external: vi.fn(), hash: vi.fn(), status: vi.fn(),
  resolve: vi.fn(), connection: vi.fn(), plugins: vi.fn() }));
vi.mock('../../../src/services/ai/assistantStream', () => ({
  streamAssistantReply: provider.stream, resolveAssistantModel: provider.resolve }));
vi.mock('../../../src/services/ai/helpers', () => ({ resolveGeneralModelConnection: provider.connection }));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: () => ({ installedPlugins: provider.plugins() }) } }));
vi.mock('../../../src/services/chat/contextManager', () => ({ estimateTokens: () => 1,
  resolveAssistantContextSpec: () => ({ inputBudget: 100000 }) }));
vi.mock('../../../src/services/chat/teams/teamArtifactService', () => ({ hashTeamText: provider.hash }));
vi.mock('../../../src/services/chat/externalAgents/externalAgentService', () => ({
  executeExternalAgent: provider.external,
  getExternalAgentStatus: provider.status,
  getExternalAgentStatusByProvider: provider.status,
}));
import { executeTeamModel, fingerprintTeamModel, TeamModelReturnedError } from '../../../src/services/chat/teams/teamModelExecutor';

const input = () => ({ projectId: 'episode-b', modelId: 'model', expectedFingerprint: 'a'.repeat(64),
  systemPrompt: '约束', userPrompt: '本集', maxOutputChars: 2000, signal: new AbortController().signal });

beforeEach(() => {
  vi.clearAllMocks();
  provider.resolve.mockReset().mockReturnValue({ selectionId: 'model', baseUrl: 'https://example.test',
    modelName: 'model', usesChatApiProtocol: false, protocol: { streamFormat: 'openai-sse' } });
  provider.connection.mockReset();
  provider.plugins.mockReset().mockReturnValue([]);
  provider.hash.mockReset().mockResolvedValue('a'.repeat(64));
  provider.status.mockResolvedValue({ available: true, executionFingerprint: 'external-runtime', models: [{ id: 'model' }] });
});

describe('团队成员协议确认', () => {
  const model = { selectionId: 'general/model', baseUrl: 'https://example.test', modelName: 'model',
    protocol: { streamFormat: 'openai-sse' }, chatApiProtocol: 'openai-compatible', usesChatApiProtocol: true };
  const installed = { id: 'qa.first', enabled: true, sourceDigest: 'a'.repeat(64), revisionDigest: 'b'.repeat(64) };
  const plugin = (pluginId = installed.id, presetId = 'primary') => ({ ...model,
    pluginProfile: { preset: 'plugin', plugin: { pluginId, presetId } } });
  const fingerprint = () => fingerprintTeamModel(input().projectId, model.selectionId);
  const run = (expectedFingerprint: string) => executeTeamModel({ ...input(), modelId: model.selectionId, expectedFingerprint });

  beforeEach(() => {
    // 在哈希边界比较输入，模拟数据不含真实凭据。
    provider.hash.mockImplementation(async (identity: string) => identity);
    provider.stream.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'done', finishReason: 'stop' });
      return '测试回复';
    });
    provider.connection.mockReturnValue({ model: { category: 'text' } });
    provider.plugins.mockReturnValue([installed, { ...installed, id: 'qa.second' }]);
    provider.resolve.mockReturnValue(plugin());
  });

  it.each(['预设', '插件', '源码', '安装版本', '跟随连接', '切回插件'])('协议来源变化后必须先重新确认（%s）', async (change) => {
    if (change === '切回插件') provider.resolve.mockReturnValue(model);
    const confirmed = await fingerprint();
    expect(await fingerprint()).toBe(confirmed);
    if (change === '预设') provider.resolve.mockReturnValue(plugin(installed.id, 'alt'));
    if (change === '插件') provider.resolve.mockReturnValue(plugin('qa.second'));
    if (change === '源码') provider.plugins.mockReturnValue([{ ...installed, sourceDigest: 'c'.repeat(64) }]);
    if (change === '安装版本') provider.plugins.mockReturnValue([{ ...installed, revisionDigest: 'd'.repeat(64) }]);
    if (change === '跟随连接') provider.resolve.mockReturnValue(model);
    if (change === '切回插件') provider.resolve.mockReturnValue(plugin());
    await expect(run(confirmed)).rejects.toThrow('模型连接已变化');
    expect(await fingerprint()).not.toBe(confirmed);
    expect(provider.stream).not.toHaveBeenCalled();
  });

  it('旧版未区分协议来源，插件与跟随连接都需要重新确认，内置连接不受影响', async () => {
    const legacy = JSON.stringify(model);
    await expect(run(legacy)).rejects.toThrow('模型连接已变化');
    provider.resolve.mockReturnValue(model);
    await expect(run(legacy)).rejects.toThrow('模型连接已变化');
    const inherited = await fingerprint();
    provider.connection.mockReturnValue({ model: { category: 'text', executionProfile: { preset: 'openai-chat' } } });
    await expect(run(inherited)).rejects.toThrow('模型连接已变化');
    provider.connection.mockReturnValue(undefined);
    const builtIn = { ...model, selectionId: 'provider/model' };
    provider.resolve.mockReturnValue(builtIn);
    expect(await fingerprintTeamModel('episode-b', builtIn.selectionId)).toBe(JSON.stringify(builtIn));
    expect(provider.stream).not.toHaveBeenCalled();
  });

  it('摘要计算期间更新插件也不能沿用刚核对的版本', async () => {
    const confirmed = await fingerprint();
    provider.hash.mockImplementationOnce(async (identity: string) => {
      provider.plugins.mockReturnValue([{ ...installed, revisionDigest: 'e'.repeat(64) }]);
      return identity;
    });
    await expect(run(confirmed)).rejects.toThrow('模型连接已变化');
    expect(provider.stream).not.toHaveBeenCalled();
  });

  it.each([
    { plugins: [] }, { plugins: [{ ...installed, enabled: false }] }, { plugins: [{ ...installed, sourceDigest: '' }] },
    { plugins: [{ ...installed, revisionDigest: '' }] },
  ])('缺少有效安装记录时拒绝确认 %#', async ({ plugins }) => {
    provider.plugins.mockReturnValue(plugins);
    await expect(fingerprint()).rejects.toThrow('协议插件');
    expect(provider.stream).not.toHaveBeenCalled();
  });
});

describe('团队模型明确返回后的用量事实', () => {
  it.each(['length', 'canceled'] as const)('%s 结束保留已返回usage，不能伪装成功或unknown', async (finishReason) => {
    provider.stream.mockImplementationOnce(async (options: { onEvent: (event: unknown) => void }) => {
      options.onEvent({ type: 'usage', inputTokens: 10, outputTokens: 20 });
      options.onEvent({ type: 'done', finishReason });
      return '部分正文';
    });
    const error = await executeTeamModel(input()).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(TeamModelReturnedError);
    expect(error).toMatchObject({ knownCompleted: false, result: { text: '部分正文', inputTokens: 10, outputTokens: 20, usageKnown: true } });
    expect(provider.stream).toHaveBeenCalledTimes(1);
  });

  it.each([
    { inputTokens: 7, outputTokens: 3 }, { inputTokens: 0, outputTokens: 0 },
    { inputTokens: 7, outputTokens: undefined }, { inputTokens: undefined, outputTokens: 0 },
  ])('收到用量后流抛错仍保留已知字段，不能确认执行结果 %#', async ({ inputTokens, outputTokens }) => {
    const failure = new Error('未返回正文');
    provider.stream.mockImplementationOnce(async (options: { onEvent: (event: unknown) => void }) => {
      options.onEvent({ type: 'usage', inputTokens });
      options.onEvent({ type: 'usage', outputTokens });
      options.onEvent({ type: 'done', finishReason: 'error' });
      throw failure;
    });
    const error = await executeTeamModel(input()).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(TeamModelReturnedError);
    expect(error).toMatchObject({ cause: failure, knownCompleted: undefined, result: { text: '', inputTokens,
      outputTokens, usageKnown: inputTokens !== undefined && outputTokens !== undefined } });
    expect(provider.stream).toHaveBeenCalledTimes(1);
  });

  it('无有效用量时保留原始异常，不采纳错误体字段', async () => {
    const failure = Object.assign(new Error('调用失败'), { usage: { inputTokens: 7, outputTokens: 3 } });
    provider.stream.mockImplementationOnce(async (options: { onEvent: (event: unknown) => void }) => {
      options.onEvent({ type: 'usage', inputTokens: -1, outputTokens: 2.5 });
      throw failure;
    });
    await expect(executeTeamModel(input())).rejects.toBe(failure);
  });

  it('外部成员已返回但最终身份复核失败，仍保留原结果用量并报告已知失败', async () => {
    provider.hash.mockResolvedValueOnce('a'.repeat(64)).mockResolvedValueOnce('b'.repeat(64));
    provider.external.mockResolvedValueOnce({ text: '外部候选', inputTokens: 11, outputTokens: 22, usageKnown: true });
    const error = await executeTeamModel({ ...input(), target: { kind: 'external-agent', providerId: 'codex-app-server', modelId: 'model' },
      conversationId: 'conv', taskId: 'task', stageId: 'structure', runRevision: 1 }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(TeamModelReturnedError);
    expect(error).toMatchObject({ knownCompleted: false, result: { inputTokens: 11, outputTokens: 22, usageKnown: true } });
    expect(provider.external).toHaveBeenCalledTimes(1);
  });

  it('真实调用前再次校验原租约，拒绝时不发起 Provider', async () => {
    await expect(executeTeamModel({ ...input(), assertCurrent: () => { throw new Error('原租约失效'); } })).rejects.toThrow('原租约失效');
    expect(provider.stream).not.toHaveBeenCalled();
    expect(provider.external).not.toHaveBeenCalled();
  });
});
