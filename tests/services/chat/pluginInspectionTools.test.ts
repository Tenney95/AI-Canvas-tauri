import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMode } from '../../../src/types/agent';
import type { PluginAgentNodeAction } from '../../../src/types/plugin';
import type { CanvasContext } from '../../../src/types/project';
import { evaluateAgentToolPolicy } from '../../../src/services/chat/policyEngine';
import { createInstalledPlugin, parsePluginBundle } from '../../../src/services/plugins/pluginManifest';
import { registerPluginInspectionTools } from '../../../src/services/chat/tools/pluginInspectionTools';
import { getAgentTool, getAvailableAgentTools, prepareAgentToolCall, type AgentToolContext } from '../../../src/services/chat/toolRegistry';

const mocks = vi.hoisted(() => ({
  getState: vi.fn(), invoke: vi.fn(), apply: vi.fn(),
  execute: vi.fn<typeof import('../../../src/services/plugins/pluginRuntime').executeAssistantPluginNodeAction>(),
}));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: mocks.getState } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => true }));
vi.mock('../../../src/services/plugins/pluginRuntime', () => ({ executeAssistantPluginNodeAction: mocks.execute }));

let unregisters: Array<() => void> = [];
beforeEach(() => {
  mocks.getState.mockReturnValue({ installedPlugins: [] });
  unregisters = registerPluginInspectionTools();
});
afterEach(() => { unregisters.forEach((unregister) => unregister()); unregisters = []; });
describe('readonly plugin inspection tool', () => {
  it('registers read-only and returns bounded public contracts without task lookup', async () => {
    const tool = getAgentTool('plugin_host_inspect')!;
    expect(tool.effect).toBe('read');
    const context: AgentToolContext = { taskId: '', projectId: 'project', conversationId: 'conversation', mode: 'plan', signal: new AbortController().signal };
    const result = await tool.execute(context, { section: 'host' });
    expect(result.status).toBe('success');
    expect(JSON.parse(result.modelContent).entries[0].id).toBe('host');
    expect(result.modelContent).not.toContain('apiKey');
    const cancelled = new AbortController(); cancelled.abort();
    expect((await tool.execute({ ...context, signal: cancelled.signal }, {})).status).toBe('error');
  });
});

const listTool = 'plugin_node_list_actions';
const runTool = 'plugin_node_run_action';
const canvas: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
  projectId: 'project', canvasId: 'canvas', episodeId: null, projectEpoch: 1, canvasEpoch: 1, canvasRevision: 3 };

function documentedPlugin() {
  const guide = readFileSync(new URL('../../../doc/插件开发规范.md', import.meta.url), 'utf8');
  const example = guide.split('## 3. 最小可运行示例')[1].split('## 4.')[0];
  const manifest = /```json\r?\n([\s\S]*?)```/.exec(example)![1];
  const source = /```javascript\r?\n([\s\S]*?)```/.exec(example)![1];
  return { ...createInstalledPlugin(parsePluginBundle(manifest, source), source),
    sourceDigest: 'a'.repeat(64), revisionDigest: 'b'.repeat(64) };
}

function setupProject(mode: AgentMode) {
  const plugin = documentedPlugin();
  const context: AgentToolContext = { projectId: canvas.canvasId, executionContext: canvas, taskId: 'task', conversationId: 'chat',
    baseRevision: canvas.canvasRevision, mode, signal: new AbortController().signal };
  const task = { id: context.taskId, conversationId: context.conversationId, projectId: context.projectId, status: 'running', mode };
  const state = { currentProjectId: canvas.canvasId, projectExecutionContext: canvas, agentTasks: [task],
    installedPlugins: [plugin], conversations: [{ id: context.conversationId, agentMode: mode }], getCurrentRevision: () => 3,
    nodes: [{ id: 'text', type: 'ai-text', position: { x: 1, y: 2 }, data: { type: 'ai-text', label: '文本', output: 'hello' } }] };
  const proof = { pluginId: plugin.id, exists: true, enabled: true, runtime: 'javascript', healthCode: 'ready',
    manifestVerified: true, snapshotVerified: true, declaredToolIds: ['uppercase-output'],
    activeSourceDigest: plugin.sourceDigest, activeRevisionDigest: plugin.revisionDigest, dependencyFingerprint: 'c'.repeat(64) };
  mocks.getState.mockReturnValue(state);
  mocks.invoke.mockReset().mockResolvedValue(proof);
  mocks.apply.mockReset().mockReturnValue({ changedFields: ['output'] });
  // 注册、权限和两次原生身份比对走真实代码；这里只替代最后的插件运行。
  mocks.execute.mockReset().mockImplementation(async (request) => {
    request.assertAuthorized();
    await request.verifyManifest();
    request.assertAuthorized();
    return mocks.apply(request.nodeId, request.parameters);
  });
  return { context, plugin, proof, state };
}

function prepare(toolId: string, input: unknown, context: AgentToolContext) {
  return prepareAgentToolCall({ callId: 'call', toolId, input }, context);
}

function prepared(toolId: string, input: unknown, context: AgentToolContext) {
  const result = prepare(toolId, input, context);
  if (!result.ok) throw new Error(result.result.summary);
  return result.prepared;
}

async function listedActions(context: AgentToolContext): Promise<PluginAgentNodeAction[]> {
  const list = prepared(listTool, { nodeId: 'text' }, context);
  expect(evaluateAgentToolPolicy(list.definition, list.input, context).outcome).toBe('allow');
  const result = await list.definition.execute(context, list.input);
  expect(result.status).toBe('success');
  return JSON.parse(result.modelContent).actions;
}

function runInput(action: PluginAgentNodeAction) {
  const { nodeId, pluginId, toolId, sourceDigest, revisionDigest, dependencyFingerprint } = action;
  return { nodeId, pluginId, toolId, sourceDigest, revisionDigest, dependencyFingerprint, parameters: { prefix: '标题：' } };
}

describe('项目助手的节点插件动作', () => {
  it.each(['collaborative', 'autonomous'] as const)('%s 核实安装的示例后，按当前模式执行输出转大写动作', async (mode) => {
    const { context, plugin } = setupProject(mode);
    const actions = await listedActions(context);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ nodeId: 'text', pluginId: plugin.id, toolId: 'uppercase-output',
      fields: [{ id: 'prefix', type: 'text' }], outputFields: ['output'] });
    expect(mocks.invoke).toHaveBeenCalledWith('get_plugin_registration_status', { pluginId: plugin.id,
      manifestJson: JSON.stringify(plugin.manifest) });
    expect(JSON.stringify(actions)).not.toContain('definePlugin(');
    const run = prepared(runTool, runInput(actions[0]), context);
    const decision = evaluateAgentToolPolicy(run.definition, run.input, context);
    expect(mocks.execute).not.toHaveBeenCalled();
    if (mode === 'collaborative') {
      expect(decision).toMatchObject({ outcome: 'require_approval', approvalKind: 'canvas_write' });
      const display = run.definition.buildInputDisplay?.(run.input, context);
      expect(display?.references).toContainEqual(expect.objectContaining({ kind: 'node', id: 'text' }));
      expect(display?.fields).toContainEqual(expect.objectContaining({ value: '标题：' }));
      expect(mocks.apply).not.toHaveBeenCalled();
      return;
    }
    expect(decision.outcome).toBe('allow');
    const result = await run.definition.execute(context, run.input);
    expect(mocks.apply).toHaveBeenCalledOnce();
    expect(mocks.apply).toHaveBeenCalledWith('text', { prefix: '标题：' });
    expect(JSON.parse(result.modelContent)).toEqual({ nodeId: 'text', pluginId: plugin.id, toolId: 'uppercase-output', changedFields: ['output'] });
  });

  it('在审批前拒绝未声明的表单字段、错误类型和旧版本摘要', async () => {
    const { context } = setupProject('collaborative');
    const input = runInput((await listedActions(context))[0]);
    for (const patch of [{ parameters: { extra: true } }, { parameters: { prefix: 123 } },
      { revisionDigest: 'd'.repeat(64) }, { sourceDigest: 'e'.repeat(64) }, { source: 'untrusted' }]) {
      expect(prepare(runTool, { ...input, ...patch }, context).ok).toBe(false);
    }
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([{ manifestVerified: false }, { snapshotVerified: false }, { activeRevisionDigest: 'e'.repeat(64) },
    { runtime: 'python' }, { declaredToolIds: [] }, { healthCode: 'blocked' }])('查询隐藏缺少有效原生证据的动作 %j', async (change) => {
    const { context, proof } = setupProject('plan');
    mocks.invoke.mockResolvedValue({ ...proof, ...change });
    expect(await listedActions(context)).toEqual([]);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('第一页没有通过核验的动作时，游标仍能翻到下一页', async () => {
    const { context, plugin, proof, state } = setupProject('plan');
    const secondId = 'example.uppercase-second';
    state.installedPlugins.push({ ...plugin, id: secondId, manifest: { ...plugin.manifest, id: secondId } });
    mocks.invoke.mockResolvedValueOnce({ ...proof, manifestVerified: false }).mockResolvedValueOnce({ ...proof, pluginId: secondId });
    const first = prepared(listTool, { nodeId: 'text', limit: 1 }, context);
    const firstPage = JSON.parse((await first.definition.execute(context, first.input)).modelContent);
    expect(firstPage).toEqual({ candidateCount: 2, nextOffset: 1, hasMore: true, actions: [] });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    const second = prepared(listTool, { nodeId: 'text', offset: firstPage.nextOffset, limit: 1 }, context);
    const secondPage = JSON.parse((await second.definition.execute(context, second.input)).modelContent);
    expect(secondPage).toMatchObject({ candidateCount: 2, nextOffset: 2, hasMore: false, actions: [{ pluginId: secondId }] });
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it.each([{ dependencyFingerprint: 'f'.repeat(64) }, { activeSourceDigest: 'e'.repeat(64) },
    { manifestVerified: false }])('选定后原生证明发生变化即停止写回 %j', async (change) => {
    const { context, proof } = setupProject('autonomous');
    const input = runInput((await listedActions(context))[0]);
    const run = prepared(runTool, input, context);
    expect(evaluateAgentToolPolicy(run.definition, run.input, context).outcome).toBe('allow');
    mocks.invoke.mockResolvedValue({ ...proof, ...change });
    await expect(run.definition.execute(context, run.input)).rejects.toThrow();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('Plan 可以查询，Plan、通用助手和 MCP 都不能领取写动作', async () => {
    const { context } = setupProject('plan');
    const input = runInput((await listedActions(context))[0]);
    for (const denied of [context, { ...context, mode: 'autonomous' as const, projectId: 'assistant-global' },
      { ...context, mode: 'autonomous' as const, mcpSessionId: 'session' },
      { ...context, mode: 'autonomous' as const, conversationId: 'mcp-control-canvas' }]) {
      expect(getAvailableAgentTools(denied).some((tool) => tool.id === runTool)).toBe(false);
      expect(prepare(runTool, input, denied)).toMatchObject({ ok: false, result: { status: 'denied' } });
    }
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
