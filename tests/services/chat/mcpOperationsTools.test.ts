/**
 * mcpOperationsTools — 回归测试：MCP operation domains。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSeriesAgentTools } from '../../../src/services/chat/tools/seriesTools';
import { registerDramaAssetAgentTools } from '../../../src/services/chat/tools/dramaAssetTools';
import { registerConversationAgentTools } from '../../../src/services/chat/tools/conversationTools';
import { registerHistoryAgentTools } from '../../../src/services/chat/tools/historyTools';
import { clearAgentToolRegistryForTests, getAgentTool, type AgentToolContext } from '../../../src/services/chat/toolRegistry';
import { useAppStore } from '../../../src/store/useAppStore';
import type { NativeProjectViewItem } from '../../../src/store/nativeProjectView';

function context(): AgentToolContext {
  return { taskId: 'mcp-audit-task', projectId: 'series-1', conversationId: 'mcp-control-series-1', mode: 'autonomous', baseRevision: 0, signal: new AbortController().signal };
}

let unregisters: Array<() => void> = [];

beforeEach(() => {
  clearAgentToolRegistryForTests();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: 'series-1',
    projects: [
      { id: 'series-1', name: '短剧', createdAt: 1, updatedAt: 1, series: { script: '全剧剧本' } },
      { id: 'episode-1', parentId: 'series-1', episodeNo: 1, episodeOutline: '第一集', name: '第 1 集', createdAt: 2, updatedAt: 2 },
    ],
  });
  unregisters = [...registerSeriesAgentTools(), ...registerDramaAssetAgentTools(), ...registerConversationAgentTools(), ...registerHistoryAgentTools()];
});

afterEach(() => {
  unregisters.forEach((unregister) => unregister());
  clearAgentToolRegistryForTests();
});

describe('MCP operation domains', () => {
  it('waits for the target task, releasing on approval or cancellation without changing it', async () => {
    const target = useAppStore.getState().createAgentTask({ ...context(), taskId: 'original', userMessageId: 'msg', goal: '测试' });
    const tool = getAgentTool('agent_task_get')!;
    const wait = { taskId: target.id, waitMs: 30_000 };
    const result = tool.execute(context(), wait);
    useAppStore.getState().updateAgentTask(target.id, { status: 'waiting_approval' });
    expect(JSON.parse((await result).modelContent).task.status).toBe('waiting_approval');
    useAppStore.getState().updateAgentTask(target.id, { status: 'running' });
    const stop = new AbortController();
    const abandoned = tool.execute({ ...context(), signal: stop.signal }, wait);
    stop.abort();
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
    expect(useAppStore.getState().agentTasks.find((item) => item.id === target.id)?.status).toBe('running');
    const changed = tool.execute(context(), wait);
    useAppStore.setState({ currentProjectId: 'episode-1' });
    expect(await changed).toMatchObject({ status: 'error', errorCode: 'CONTEXT_REFRESH_REQUIRED' });
  });

  it('registers series, voice, conversation, task and history management tools', () => {
    const ids = [
      'series_get_state', 'series_update_script', 'episode_update_outline', 'episode_move', 'episode_delete',
      'drama_voice_update', 'drama_voice_set_primary', 'drama_voice_delete',
      'conversation_list', 'conversation_get', 'conversation_create', 'conversation_update', 'conversation_switch', 'conversation_delete',
      'agent_task_list', 'agent_task_get', 'agent_task_control', 'agent_task_delete',
      'history_undo', 'history_redo', 'history_list', 'history_delete_entry', 'history_clear_node', 'history_clear_all',
    ];
    for (const id of ids) expect(getAgentTool(id), id).toBeDefined();
  });

  it('updates episode content and reorders through existing Store actions', async () => {
    const updateEpisodeOutline = vi.fn(async () => true);
    const moveEpisode = vi.fn(async () => true);
    useAppStore.setState({ updateEpisodeOutline, moveEpisode });

    expect((await getAgentTool('episode_update_outline')!.execute(context(), { episodeId: 'episode-1', outline: '新大纲' })).status).toBe('success');
    expect((await getAgentTool('episode_move')!.execute(context(), { episodeId: 'episode-1', direction: 1 })).status).toBe('success');
    expect(updateEpisodeOutline).toHaveBeenCalledWith('episode-1', '新大纲');
    expect(moveEpisode).toHaveBeenCalledWith('episode-1', 1);
  });

  it('manages shared work conversations from an episode and keeps other canvases’ audit records private', async () => {
    useAppStore.setState({ currentProjectId: 'episode-1', loadConversationMessages: vi.fn(async () => {}) });
    const episode = { ...context(), projectId: 'episode-1', conversationId: 'mcp-control-episode-1' };
    const execute = (tool: string, input: Record<string, unknown>) => getAgentTool(tool)!.execute(episode, input);
    const active = useAppStore.getState().createConversation('episode-1', '正在写');
    useAppStore.getState().setChatComposerLiveDraft('未发送的草稿', active);
    const created = await execute('conversation_create', { title: '后台对话', activate: false });
    const id = JSON.parse(created.modelContent).conversation.id as string;
    expect(useAppStore.getState()).toMatchObject({ activeConversationId: active, chatComposerLiveDraft: '未发送的草稿' });
    const base = useAppStore.getState().conversations.find((item) => item.id === id)!;
    expect(base.projectId).toBe('series-1');
    useAppStore.setState((state) => ({ conversations: [...state.conversations,
      { ...base, id: 'outside', projectId: 'other-series' },
      { ...base, id: 'mcp-control-series-1' },
      { ...base, id: episode.conversationId, projectId: episode.projectId },
    ] }));
    const listed = await execute('conversation_list', {});
    expect(JSON.parse(listed.modelContent).conversations.map((item: { id: string }) => item.id))
      .toEqual([active, id, episode.conversationId]);
    for (const hiddenId of ['outside', 'mcp-control-series-1']) {
      expect((await execute('conversation_get', { conversationId: hiddenId })).status).toBe('error');
      expect(getAgentTool('conversation_delete')!.authorize?.(episode, { conversationId: hiddenId })).toMatchObject({ allowed: false });
      expect((await execute('conversation_delete', { conversationId: hiddenId })).status).toBe('error');
    }
    expect((await execute('conversation_update', { conversationId: id, pinned: true })).status).toBe('success');
    expect(useAppStore.getState().conversations.find((item) => item.id === id)).toMatchObject({ title: '后台对话', titleSource: 'user', pinned: true });
    expect((await execute('conversation_update', { conversationId: id, title: '   ' })).status).toBe('error');
    expect(JSON.parse((await execute('conversation_update', { conversationId: id, title: ' 新标题 ' })).modelContent).conversation.title).toBe('新标题');
    expect(JSON.parse((await execute('conversation_get', { conversationId: id })).modelContent).conversation.pinned).toBe(true);
    expect((await execute('conversation_switch', { conversationId: id })).status).toBe('success');
    expect(useAppStore.getState().activeConversationId).toBe(id);
    expect((await execute('conversation_delete', { conversationId: id })).status).toBe('success');
    expect(useAppStore.getState().conversations.some((item) => item.id === id)).toBe(false);
    const next = await execute('conversation_create', {});
    expect(JSON.parse(next.modelContent).conversation.active).toBe(true);
  });

  it('finds a native work conversation and a previous canvas’s ordinary conversation from another canvas', async () => {
    const projectId = 'p2-work';
    const canvases: NativeProjectViewItem[] = ['c2-first', 'c2-next'].map((id) => ({
      id, name: id, parentId: projectId, createdAt: 1, updatedAt: 1,
      nativeView: { projectId, canvasId: id, episodeId: null },
    }));
    useAppStore.setState({ projects: canvases, currentProjectId: canvases[1].id });
    const request = { ...context(), projectId: canvases[1].id, conversationId: `mcp-control-${canvases[1].id}` };
    const created = await getAgentTool('conversation_create')!.execute(request, { activate: false });
    const id = JSON.parse(created.modelContent).conversation.id as string;
    const base = useAppStore.getState().conversations.find((item) => item.id === id)!;
    expect(base.projectId).toBe(projectId);
    useAppStore.setState({ conversations: [base, { ...base, projectId: canvases[0].id, id: 'legacy-ordinary' },
      { ...base, projectId: canvases[0].id, id: `mcp-control-${canvases[0].id}` }] });
    const listed = await getAgentTool('conversation_list')!.execute(request, {});
    expect(JSON.parse(listed.modelContent).conversations.map((item: { id: string }) => item.id)).toEqual([id, 'legacy-ordinary']);
  });

  it('creates and deletes a conversation while protecting the MCP control conversation', async () => {
    const created = await getAgentTool('conversation_create')!.execute(context(), { title: '分析会话', activate: true });
    const conversationId = JSON.parse(created.modelContent).conversation.id as string;
    const deleted = await getAgentTool('conversation_delete')!.execute(context(), { conversationId });

    expect(created.status).toBe('success');
    expect(deleted.status).toBe('success');
    expect(useAppStore.getState().conversations.some((item) => item.id === conversationId)).toBe(false);
    expect(getAgentTool('conversation_delete')!.authorize?.(context(), { conversationId: 'mcp-control-series-1' })).toMatchObject({ allowed: false });
  });
});
