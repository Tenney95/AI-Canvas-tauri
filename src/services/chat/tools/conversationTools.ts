/** MCP 专用会话与 AgentTask 管理工具。 */
import { AGENT_TERMINAL_STATUSES, type AgentTask } from '../../../types/agent';
import type { ChatConversation } from '../../../types/chat';
import { resolveConversationProjectScope } from '../conversationProjectScope';
import { useAppStore } from '../../../store/useAppStore';
import { pauseAgentTask, stopAgentTask } from '../agentTaskControl';
import { resumeAgentTaskExecution } from '../conversationExecutionController';
import { registerAgentTool, type AgentToolContext, type AgentToolExecutionResult } from '../toolRegistry';
import { getMcpOperationReceipt } from '../../mcp/mcpOperationService';

const mcpOnly = (context: { conversationId: string }) => context.conversationId.startsWith('mcp-control-');
const authorize = (context: { projectId: string; conversationId: string }) => ({ allowed: mcpOnly(context) && useAppStore.getState().currentProjectId === context.projectId, reason: '会话与任务管理只允许当前项目的 MCP 控制会话调用' });
const fail = (summary: string, errorCode: string): AgentToolExecutionResult => ({ status: 'error', summary, modelContent: summary, errorCode });

function currentConversations(projectId: string) {
  const state = useAppStore.getState();
  if (state.currentProjectId !== projectId) return [];
  const scope = resolveConversationProjectScope(state.projects, projectId);
  return state.conversations.filter((item) => !item.deletedAt && (item.id.startsWith('mcp-control-')
    ? item.id === `mcp-control-${projectId}` && item.projectId === projectId
    : scope.projectIds.has(item.projectId)));
}

function publicConversation(conversation: ChatConversation) {
  return { id: conversation.id, title: conversation.title, pinned: conversation.pinned, archived: conversation.archived,
    mode: conversation.agentMode, active: conversation.id === useAppStore.getState().activeConversationId,
    messageCount: conversation.messageCount, createdAt: conversation.createdAt, updatedAt: conversation.updatedAt };
}

function publicTask(task: AgentTask | undefined, details = false) {
  return task && {
    id: task.id, conversationId: task.conversationId, status: task.status, mode: task.mode,
    goal: task.goal.slice(0, 500), modelRounds: task.modelRounds, toolCallCount: task.toolCallCount,
    resumeCount: task.resumeCount ?? 0, resultSummary: task.resultSummary, errorCode: task.errorCode,
    createdAt: task.createdAt, updatedAt: task.updatedAt,
    ...(task.mcpOperation ? { operationId: task.mcpOperation.bindingId } : {}),
    ...(details ? { steps: task.steps.map((step) => ({ id: step.id, index: step.index, kind: step.kind, title: step.title, status: step.status, toolId: step.toolCall?.toolId, errorCode: step.errorCode })) } : {}),
  };
}

function taskInProject(projectId: string, taskId: string) {
  return useAppStore.getState().agentTasks.find((task) => task.id === taskId && task.projectId === projectId);
}

/** 仅等待指定任务；暂停或需要本人选择时马上返回，不代答或恢复。 */
async function waitForTask(context: AgentToolContext, taskId: string, waitMs: number) {
  const settled = () => {
    const task = taskInProject(context.projectId, taskId);
    return !task || context.signal.aborted || useAppStore.getState().currentProjectId !== context.projectId
      || AGENT_TERMINAL_STATUSES.has(task.status) || task.status === 'paused' || task.status === 'waiting_approval';
  };
  if (!waitMs || settled()) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      context.signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if ((state.agentTasks !== previous.agentTasks || state.currentProjectId !== previous.currentProjectId) && settled()) finish();
    });
    context.signal.addEventListener('abort', finish, { once: true });
    if (settled()) finish();
  });
}

export function registerConversationAgentTools(): Array<() => void> {
  const common = { isAvailable: mcpOnly, authorize };
  return [
    registerAgentTool<{ operationKey?: string; operationId?: string; legacyProjectId?: string; auditScope?: 'deleted-target' }>({
      id: 'mcp_operation_get', title: '查询原 MCP 操作回执', effect: 'read', ...common,
      description: '查询原 MCP 操作；operationKey 与 operationId 只传一个。查询条件放 arguments。跨分集查询显式传原legacyProjectId（旧Canvas ID），只允许同整剧别名；已删除目标另须auditScope=deleted-target及保留审计的删除标记。历史查询不创建任务、不变更原key/binding/预算、不重投。运行中等待后重查；partial/unknown 时先只读核实，不能用新 key 重投。完整正文不持久化，resultAvailable=false 不代表原操作未完成。',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        operationKey: { type: 'string', minLength: 1, maxLength: 128 },
        operationId: { type: 'string', minLength: 1, maxLength: 128 },
        legacyProjectId: { type: 'string', minLength: 1, maxLength: 180 },
        auditScope: { type: 'string', enum: ['deleted-target'] },
      } },
      summarizeInput: () => '读取当前项目的原 MCP 操作回执',
      execute: async (context, input) => {
        // 历史范围只由MCP主窗口控制层只读处理，普通工具执行器不能借参数绕过scope。
        if (input.legacyProjectId !== undefined || input.auditScope !== undefined) return fail('历史回执须通过MCP只读审计入口查询', 'MCP_OPERATION_QUERY_FAILED');
        if (context.signal.aborted) return fail('操作查询已取消', 'MCP_OPERATION_QUERY_ABORTED');
        try {
          const operation = await getMcpOperationReceipt(context.projectId, input);
          if (context.signal.aborted) return fail('操作查询已取消', 'MCP_OPERATION_QUERY_ABORTED');
          return operation ? { status: 'success', summary: `原操作状态：${operation.status}`, modelContent: JSON.stringify({ operation }) }
            : fail('没有找到原操作回执；这不证明付费操作未提交，请先只读核实，勿直接重投', 'MCP_OPERATION_NOT_FOUND');
        } catch (error) { return fail(error instanceof Error ? error.message : '操作回执读取失败', 'MCP_OPERATION_QUERY_FAILED'); }
      },
    }),
    registerAgentTool<Record<string, never>>({
      id: 'conversation_list', title: '列出对话', description: '列出当前作品的对话元数据。', effect: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }, ...common,
      execute: async (context) => {
        const conversations = currentConversations(context.projectId).map(publicConversation);
        return { status: 'success', summary: `找到 ${conversations.length} 个对话`, modelContent: JSON.stringify({ conversations }) };
      },
    }),
    registerAgentTool<{ conversationId: string }>({
      id: 'conversation_get', title: '读取对话状态', description: '读取一个对话的元数据和任务摘要，不返回消息正文。', effect: 'read',
      inputSchema: { type: 'object', required: ['conversationId'], additionalProperties: false, properties: { conversationId: { type: 'string', minLength: 1, maxLength: 180 } } }, ...common,
      execute: async (context, input) => {
        const conversation = currentConversations(context.projectId).find((item) => item.id === input.conversationId);
        if (!conversation) return fail('对话不存在', 'CONVERSATION_NOT_FOUND');
        const tasks = useAppStore.getState().agentTasks.filter((task) => task.conversationId === conversation.id && task.projectId === context.projectId).map((task) => publicTask(task));
        return { status: 'success', summary: `已读取对话“${conversation.title}”`, modelContent: JSON.stringify({ conversation: publicConversation(conversation), tasks }) };
      },
    }),
    registerAgentTool<{ title?: string; activate?: boolean }>({
      id: 'conversation_create', title: '创建对话', description: '在当前作品创建新对话。默认激活，传 activate=false 可保留当前对话和草稿。', effect: 'config_write',
      inputSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 120 }, activate: { type: 'boolean' } } }, ...common,
      execute: async (context, input) => {
        const id = useAppStore.getState().createConversation(context.projectId, input.title?.trim(), undefined, input.activate);
        const conversation = useAppStore.getState().conversations.find((item) => item.id === id)!;
        return { status: 'success', summary: '已创建对话', modelContent: JSON.stringify({ conversation: publicConversation(conversation) }) };
      },
    }),
    registerAgentTool<{ conversationId: string; title?: string; pinned?: boolean; archived?: boolean }>({
      id: 'conversation_update', title: '更新对话', description: '更新对话标题、置顶或归档状态。', effect: 'config_write',
      inputSchema: { type: 'object', required: ['conversationId'], additionalProperties: false, properties: { conversationId: { type: 'string', minLength: 1, maxLength: 180 }, title: { type: 'string', minLength: 1, maxLength: 120 }, pinned: { type: 'boolean' }, archived: { type: 'boolean' } } }, ...common,
      execute: async (context, input) => {
        const existing = currentConversations(context.projectId).find((item) => item.id === input.conversationId);
        if (!existing) return fail('对话不存在', 'CONVERSATION_NOT_FOUND');
        const title = input.title?.trim();
        if (input.title !== undefined && !title) return fail('对话标题不能为空', 'CONVERSATION_TITLE_EMPTY');
        const { conversationId: _id, title: _title, ...changes } = input;
        useAppStore.getState().updateConversation(existing.id, { ...changes, ...(title ? { title, titleSource: 'user' as const } : {}) });
        const updated = useAppStore.getState().conversations.find((item) => item.id === existing.id)!;
        return { status: 'success', summary: `已更新对话“${updated.title}”`, modelContent: JSON.stringify({ conversation: publicConversation(updated) }) };
      },
    }),
    registerAgentTool<{ conversationId: string }>({
      id: 'conversation_switch', title: '切换活动对话', description: '把当前作品的指定对话设为活动对话。', effect: 'config_write',
      inputSchema: { type: 'object', required: ['conversationId'], additionalProperties: false, properties: { conversationId: { type: 'string', minLength: 1, maxLength: 180 } } }, ...common,
      execute: async (context, input) => {
        const existing = currentConversations(context.projectId).find((item) => item.id === input.conversationId);
        if (!existing) return fail('对话不存在', 'CONVERSATION_NOT_FOUND');
        useAppStore.getState().setActiveConversation(existing.id);
        await useAppStore.getState().loadConversationMessages(existing.id);
        const active = currentConversations(context.projectId).find((item) => item.id === useAppStore.getState().activeConversationId);
        if (active?.id !== existing.id) return fail('活动对话已变化', 'CONVERSATION_CHANGED');
        return { status: 'success', summary: `已切换到对话“${active.title}”`, modelContent: JSON.stringify({ conversation: publicConversation(active) }) };
      },
    }),
    registerAgentTool<{ conversationId: string }>({
      id: 'conversation_delete', title: '删除对话', description: '软删除指定对话并停止、清理其 AgentTask。MCP 控制对话自身不可删除。', effect: 'permanent_delete',
      inputSchema: { type: 'object', required: ['conversationId'], additionalProperties: false, properties: { conversationId: { type: 'string', minLength: 1, maxLength: 180 } } }, ...common,
      authorize: (context, input) => ({ allowed: mcpOnly(context) && input.conversationId !== context.conversationId
        && currentConversations(context.projectId).some((item) => item.id === input.conversationId),
      reason: '对话不存在、不是当前作品对话，或不能删除 MCP 控制对话自身' }),
      execute: async (context, input) => {
        const existing = currentConversations(context.projectId).find((item) => item.id === input.conversationId);
        if (!existing || existing.id === context.conversationId) return fail('此对话不可删除', 'CONVERSATION_NOT_FOUND');
        useAppStore.getState().removeConversation(existing.id);
        useAppStore.getState().removeConversationAgentTasks(existing.id);
        return { status: 'success', summary: `已删除对话“${existing.title}”`, modelContent: JSON.stringify({ deleted: true, conversationId: existing.id }) };
      },
    }),
    registerAgentTool<{ offset?: number; limit?: number }>({
      id: 'agent_task_list', title: '列出 Agent 任务', effect: 'read', ...common,
      description: '列出当前项目的 AgentTask 摘要。用 limit 和 offset 分页时排除 MCP 任务列表和查询自身的审计记录，每页最多 100 项。省略两者时兼容原完整列表。',
      inputSchema: { type: 'object', properties: {
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      }, additionalProperties: false },
      execute: async (context, input) => {
        const paged = input.offset !== undefined || input.limit !== undefined;
        const all = useAppStore.getState().agentTasks.filter((item) => item.projectId === context.projectId
          && (!paged || (item.id !== context.taskId && !(mcpOnly(item) && item.steps.some(
            (step) => step.toolCall?.toolId === 'agent_task_list' || step.toolCall?.toolId === 'agent_task_get')))));
        const offset = input.offset ?? 0;
        const tasks = (paged ? all.slice(offset, offset + (input.limit ?? 50)) : all).map((task) => publicTask(task));
        const next = offset + tasks.length;
        return { status: 'success', summary: `找到 ${all.length} 个 Agent 任务`,
          modelContent: JSON.stringify({ tasks, ...(paged ? { total: all.length, nextOffset: next < all.length ? next : null } : {}) }) };
      },
    }),
    registerAgentTool<{ taskId: string; waitMs?: number }>({
      id: 'agent_task_get', title: '读取 Agent 任务', effect: 'read', ...common,
      description: '读取指定任务和脱敏步骤。可用 waitMs 等待至多 30 秒，完成、失败、停止、暂停或等待本人选择时提前返回。等待结束只读状态，不会改变目标任务。',
      inputSchema: { type: 'object', required: ['taskId'], additionalProperties: false, properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 180 }, waitMs: { type: 'integer', minimum: 0, maximum: 30_000 },
      } },
      execute: async (context, input) => {
        if (input.waitMs && input.taskId === context.taskId) return fail('不能等待当前查询任务自身', 'AGENT_TASK_SELF_WAIT');
        if (input.waitMs) await waitForTask(context, input.taskId, input.waitMs);
        context.signal.throwIfAborted();
        if (!authorize(context).allowed) return fail('任务查询项目已切换', 'CONTEXT_REFRESH_REQUIRED');
        const task = taskInProject(context.projectId, input.taskId);
        return task ? { status: 'success', summary: '已读取 Agent 任务', modelContent: JSON.stringify({ task: publicTask(task, true) }) }
          : fail('Agent 任务不存在', 'AGENT_TASK_NOT_FOUND');
      },
    }),
    registerAgentTool<{ taskId: string; action: 'pause' | 'resume' | 'stop' }>({ id: 'agent_task_control', title: '控制 Agent 任务', description: '暂停、继续或停止当前项目的另一项 AgentTask。', effect: 'config_write', inputSchema: { type: 'object', required: ['taskId', 'action'], additionalProperties: false, properties: { taskId: { type: 'string', minLength: 1, maxLength: 180 }, action: { type: 'string', enum: ['pause', 'resume', 'stop'] } } }, ...common, authorize: (context, input) => ({ allowed: mcpOnly(context) && input.taskId !== context.taskId && useAppStore.getState().agentTasks.some((task) => task.id === input.taskId && task.projectId === context.projectId), reason: '任务不存在、不属于当前项目，或不能控制当前 MCP 审计任务自身' }), execute: async (context, input) => { try { if (input.action === 'pause') pauseAgentTask(input.taskId, 'mcp_paused'); else if (input.action === 'stop') stopAgentTask(input.taskId); else { const result = resumeAgentTaskExecution(input.taskId); if (!result.ok) return fail(result.message || '任务无法继续', result.errorCode || 'AGENT_RESUME_FAILED'); } return { status: 'success', summary: `已${input.action === 'pause' ? '暂停' : input.action === 'stop' ? '停止' : '继续'} Agent 任务`, modelContent: JSON.stringify({ task: publicTask(taskInProject(context.projectId, input.taskId)) }) }; } catch (error) { return fail(error instanceof Error ? error.message : '任务控制失败', 'AGENT_TASK_CONTROL_FAILED'); } } }),
    registerAgentTool<{ taskId: string }>({ id: 'agent_task_delete', title: '删除 Agent 任务', description: '永久删除一个已结束的 AgentTask。', effect: 'permanent_delete', inputSchema: { type: 'object', required: ['taskId'], additionalProperties: false, properties: { taskId: { type: 'string', minLength: 1, maxLength: 180 } } }, ...common, authorize: (context, input) => { const task = useAppStore.getState().agentTasks.find((item) => item.id === input.taskId); return { allowed: mcpOnly(context) && input.taskId !== context.taskId && task?.projectId === context.projectId && ['completed', 'failed', 'stopped'].includes(task.status), reason: '只能删除当前项目中已结束的其他任务' }; }, execute: async (_context, input) => { const task = useAppStore.getState().agentTasks.find((item) => item.id === input.taskId); if (!task) return fail('Agent 任务不存在', 'AGENT_TASK_NOT_FOUND'); useAppStore.getState().removeAgentTask(task.id); return { status: 'success', summary: '已删除 Agent 任务', modelContent: JSON.stringify({ deleted: true, taskId: task.id }) }; } }),
  ];
}
