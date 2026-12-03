import { useAppStore } from '../../../store/useAppStore';
import { AGENT_TERMINAL_STATUSES } from '../../../types/agent';
import type { PluginInspectInput } from '../../../types/plugin';
import { isTauri } from '@tauri-apps/api/core';
import { inspectPluginContract, PLUGIN_INSPECT_SCHEMA } from '../../plugins/pluginContractCatalog';
import { inspectPluginHealth } from '../../plugins/pluginHealthService';
import {
  executePreparedPluginAgentNodeAction, listPluginAgentNodeActions, MAX_PLUGIN_ACTIONS_PER_PAGE, preparePluginAgentNodeAction,
  type PluginAgentNodeActionInput, type PreparedPluginAgentNodeAction,
} from '../../plugins/pluginAgentNodeActions';
import { isAgentTaskBudgetLimited } from '../agentBudgetService';
import { assertAgentProjectContext } from '../agentProjectContext';
import { isGeneralAssistantScope } from '../assistantScope';
import { registerAgentTool, type AgentToolContext } from '../toolRegistry';
import { sanitizeDomainText } from '../subAgentMaterials';

type ToolContext = Omit<AgentToolContext, 'signal'>;
const listTool = 'plugin_node_list_actions';
const writeTool = 'plugin_node_run_action';
const nodeIdSchema = { type: 'string', minLength: 1, maxLength: 256 } as const;
const digestSchema = { type: 'string', minLength: 64, maxLength: 64 } as const;

function inProjectAssistant(context: ToolContext): boolean {
  const scope = context.executionContext ?? context.projectScope;
  return isTauri() && context.mcpSessionId === undefined && !context.conversationId.startsWith('mcp-control-')
    && !isGeneralAssistantScope(context.projectId) && (!scope || scope.kind === 'canvas')
    && useAppStore.getState().currentProjectId === context.projectId;
}

function assertActionScope(context: ToolContext, toolId: string) {
  const state = useAppStore.getState();
  const task = state.agentTasks.find((item) => item.id === context.taskId);
  if (!inProjectAssistant(context) || !task || task.projectId !== context.projectId || task.conversationId !== context.conversationId
    || task.mcpOperation || task.workbenchTarget || isAgentTaskBudgetLimited(task)
    || task.status === 'paused' || AGENT_TERMINAL_STATUSES.has(task.status)
    || (task.toolAllowlist && !task.toolAllowlist.includes(toolId))) throw new Error('当前助手任务无权使用此节点动作');
  assertAgentProjectContext(state, context);
  const mode = state.conversations.find((item) => item.id === task.conversationId)?.agentMode ?? task.mode;
  if (toolId === writeTool && (mode === 'plan' || context.mode === 'plan' || (mode === 'collaborative' && context.mode === 'autonomous'))) {
    throw new Error('会话权限已变化，请重新确认这次插件操作');
  }
}

function authorizeAction(context: ToolContext, toolId: string) {
  try { assertActionScope(context, toolId); return { allowed: true }; }
  catch { return { allowed: false, reason: '助手任务、画布或插件操作权限已变化' }; }
}

export function registerPluginInspectionTools(): Array<() => void> {
  const proposals = new WeakMap<PluginAgentNodeActionInput, { taskId: string; prepared: PreparedPluginAgentNodeAction }>();
  return [registerAgentTool<PluginInspectInput>({
    id: 'plugin_host_inspect', title: '读取插件宿主合同', effect: 'read',
    description: '分页读取真实插件 API、能力额度、Manifest、隔离 UI 合同和安装摘要。只读，无任意内部服务、源码或凭据；配置启用不代表原生活动状态。',
    inputSchema: PLUGIN_INSPECT_SCHEMA,
    summarizeInput: () => '读取插件公开合同',
    execute: async (context, input) => {
      if (context.signal.aborted) return { status: 'error', summary: '查询已取消', modelContent: '查询已取消' };
      try {
        const plugins = useAppStore.getState().installedPlugins;
        const result = inspectPluginContract(input, plugins);
        await Promise.all(result.entries.filter((entry) => entry.section === 'plugins').map(async (entry) => {
          const plugin = plugins.find((item) => item.id === entry.id);
          if (!plugin || context.signal.aborted) return;
          const health = await inspectPluginHealth(plugin, plugins);
          entry.contract = { ...entry.contract, nativeHealth: { ...health, reasons: health.reasons.slice(0, 4) } };
        }));
        if (context.signal.aborted) return { status: 'error', summary: '查询已取消', modelContent: '查询已取消' };
        while (result.entries.length && new TextEncoder().encode(JSON.stringify(result)).length > 16 * 1024) result.entries.pop();
        result.nextOffset = (input.offset ?? 0) + result.entries.length;
        result.hasMore = result.nextOffset < result.total;
        return { status: 'success', summary: `返回 ${result.entries.length} 项插件合同`, modelContent: JSON.stringify(result) };
      } catch { return { status: 'error', summary: '插件合同查询参数无效', modelContent: '插件合同查询参数无效' }; }
    },
  }), registerAgentTool<{ nodeId: string; offset?: number; limit?: number }>({
    id: listTool, title: '列出当前节点的插件动作', effect: 'read',
    description: '按节点 ID 查询可写回此节点的 JavaScript 动作、可写字段和表单参数。每页只列出原生核验通过的动作；如 hasMore 为 true，使用 nextOffset 继续查询，即使本页 actions 为空。',
    isAvailable: inProjectAssistant, authorize: (context) => authorizeAction(context, listTool),
    inputSchema: { type: 'object', required: ['nodeId'], additionalProperties: false,
      properties: { nodeId: nodeIdSchema, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: MAX_PLUGIN_ACTIONS_PER_PAGE } } },
    execute: async (context, input) => {
      const assertAuthorized = () => { context.signal.throwIfAborted(); assertActionScope(context, listTool); };
      assertAuthorized();
      const page = await listPluginAgentNodeActions({ ...input, projectId: context.projectId, signal: context.signal, assertAuthorized });
      assertAuthorized();
      return { status: 'success', summary: `返回 ${page.actions.length} 个可用的节点动作`, modelContent: JSON.stringify(page) };
    },
  }), registerAgentTool<PluginAgentNodeActionInput>({
    id: writeTool, title: '执行当前节点的插件动作', effect: 'canvas_write',
    description: '使用 plugin_node_list_actions 返回的同一节点、插件、工具、双摘要及依赖指纹，按表单参数执行动作。只写回指定节点，并报告实际变化的字段。',
    isAvailable: inProjectAssistant,
    inputSchema: { type: 'object', additionalProperties: false,
      required: ['nodeId', 'pluginId', 'toolId', 'sourceDigest', 'revisionDigest', 'dependencyFingerprint'],
      properties: { nodeId: nodeIdSchema, pluginId: nodeIdSchema, toolId: nodeIdSchema, sourceDigest: digestSchema,
        revisionDigest: digestSchema, dependencyFingerprint: digestSchema, parameters: { type: 'object', additionalProperties: true } } },
    resolveInput: (input, context) => {
      assertActionScope(context, writeTool);
      const prepared = preparePluginAgentNodeAction(context.projectId, input);
      const effective = { ...input, parameters: prepared.parameters };
      proposals.set(effective, { taskId: context.taskId, prepared });
      return effective;
    },
    authorize: (context, input) => {
      const permission = authorizeAction(context, writeTool);
      if (!permission.allowed) return permission;
      const proposal = proposals.get(input);
      if (proposal?.taskId !== context.taskId) return { allowed: false, reason: '请重新查询原节点的插件动作' };
      try { proposal.prepared.assertCurrent(); return permission; }
      catch { return { allowed: false, reason: '节点或插件已变化，请重新查询后执行' }; }
    },
    summarizeInput: (input) => `执行插件动作 ${input.pluginId} / ${input.toolId}`,
    buildInputDisplay: (input) => {
      const prepared = proposals.get(input)?.prepared;
      if (!prepared) return {};
      return {
        references: [{ kind: 'node', id: input.nodeId, label: input.nodeId }],
        fields: [
          { label: '插件', value: prepared.action.pluginName }, { label: '动作', value: prepared.action.title },
          { label: '允许写回', value: prepared.action.outputFields.join('、') },
          ...Object.entries(prepared.parameters).map(([label, value]) => {
            if (/password|secret|token|credential|api.?key|密钥|令牌|密码/i.test(label)) return { label, value: '已隐藏' };
            const text = String(value);
            return { label, value: text.length > 80 ? `${text.length} 字符` : sanitizeDomainText(text) };
          }),
        ],
      };
    },
    execute: async (context, input) => {
      const proposal = proposals.get(input);
      if (!proposal || proposal.taskId !== context.taskId) throw new Error('当前任务缺少原插件动作提案');
      const assertAuthorized = () => { context.signal.throwIfAborted(); assertActionScope(context, writeTool); };
      assertAuthorized();
      const { changedFields } = await executePreparedPluginAgentNodeAction(proposal.prepared, context.signal, assertAuthorized);
      const summary = changedFields.length ? `插件已更新当前节点的 ${changedFields.join('、')}` : '插件已执行，当前节点字段值相同';
      return { status: 'success', summary, modelContent: JSON.stringify({ nodeId: input.nodeId, pluginId: input.pluginId,
        toolId: input.toolId, changedFields }) };
    },
  })];
}
