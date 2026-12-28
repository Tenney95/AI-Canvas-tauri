/**
 * projectTools — 回归测试：project tools registration。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSettings } from '../../../src/types';
import type { CanvasContext } from '../../../src/types/project';
import { registerProjectAgentTools } from '../../../src/services/chat/tools/projectTools';
import {
  clearAgentToolRegistryForTests,
  getAvailableAgentTools,
  getAgentTool,
  type AgentToolContext,
} from '../../../src/services/chat/toolRegistry';
import { useAppStore } from '../../../src/store/useAppStore';
import { validateAgentToolInput } from '../../../src/services/chat/agentToolSchemas';
import {
  normalizeProjectSettings, PROJECT_IMAGE_ASPECT_RATIOS, PROJECT_IMAGE_SIZES, PROJECT_VIDEO_ASPECT_RATIOS, PROJECT_VIDEO_RESOLUTIONS,
} from '../../../src/services/projectSettingsService';
import {
  MCP_GLOBAL_TOOL_NAMES,
  MCP_SETTINGS_CONVERSATION_ID,
  MCP_SETTINGS_SCOPE_ID,
} from '../../../src/services/mcp/mcpSettingsScope';

function context(): AgentToolContext {
  return {
    taskId: 'task-project-tools',
    projectId: 'project-1',
    conversationId: 'mcp-control-project-1',
    mode: 'autonomous',
    baseRevision: 3,
    signal: new AbortController().signal,
  };
}

let unregisters: Array<() => void> = [];

beforeEach(() => {
  clearAgentToolRegistryForTests();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: 'project-1',
    projectLoadStatus: 'ready',
    projects: [{
      id: 'project-1',
      name: '主项目',
      createdAt: 1,
      updatedAt: 2,
      dataFolder: 'private-folder',
      snapshot: 'data:image/png;base64,private',
      settings: {
        visualStyle: {
          styleId: 'cinematic',
          styleName: '电影感',
          prompt: 'cinematic light',
          locked: true,
          styleReference: {
            filePath: 'C:\\private\\style.png',
            imageUrl: 'asset://private-style',
            fileName: 'style.png',
          },
        },
        promptSuffixes: { image: '保持角色一致' },
      },
    }, {
      id: 'episode-1',
      name: '第 1 集',
      createdAt: 3,
      updatedAt: 4,
      parentId: 'project-1',
      episodeNo: 1,
      episodeOutline: '不可在项目列表中泄露的正文',
    }],
  });
  unregisters = registerProjectAgentTools();
});

afterEach(() => {
  unregisters.forEach((unregister) => unregister());
  clearAgentToolRegistryForTests();
});

describe('project tools registration', () => {
  it('registers all project operations with accurate effects and closed schemas', () => {
    const expected = {
      project_list: 'read',
      project_get: 'read',
      project_create: 'canvas_write',
      project_rename: 'canvas_write',
      project_open: 'canvas_write',
      project_switch: 'canvas_write',
      project_update_settings: 'config_write',
      project_save: 'file_write',
      project_delete: 'permanent_delete',
    } as const;

    for (const [id, effect] of Object.entries(expected)) {
      const definition = getAgentTool(id);
      expect(definition?.effect).toBe(effect);
      expect(definition?.inputSchema.additionalProperties).toBe(false);
    }
  });

  it('exposes project management only to the dedicated MCP conversation', () => {
    const internalTools = getAvailableAgentTools({
      ...context(),
      conversationId: 'conversation-1',
    });
    const mcpTools = getAvailableAgentTools({
      ...context(),
      conversationId: 'mcp-control-project-1',
    });

    expect(internalTools.some((tool) => tool.id === 'project_switch')).toBe(false);
    expect(internalTools.some((tool) => tool.id === 'project_delete')).toBe(false);
    expect(mcpTools.some((tool) => tool.id === 'project_switch')).toBe(true);
    expect(mcpTools.some((tool) => tool.id === 'project_delete')).toBe(true);
  });

  it.each([
    ['imageSize', '8K'], ['imageSize', '4k'], ['imageAspectRatio', '47:19'],
    ['videoAspectRatio', '自适应'], ['videoResolution', '4K'],
    ['videoDuration', 1], ['videoDuration', 16], ['videoDuration', 600], ['videoDuration', 2.5],
  ] as const)('rejects invalid generation.%s = %s before applying any project settings', (key, value) => {
    const schema = getAgentTool('project_update_settings')!.inputSchema;
    expect(validateAgentToolInput(schema, {
      settings: { defaultModels: { audio: 'general/other' }, generation: { [key]: value } },
    }).valid).toBe(false);
  });

  it('accepts project generation choices and retains explicit clears for optional strings', () => {
    const schema = getAgentTool('project_update_settings')!.inputSchema;
    const choices = {
      imageSize: [...PROJECT_IMAGE_SIZES, ''], imageAspectRatio: [...PROJECT_IMAGE_ASPECT_RATIOS, ''],
      videoAspectRatio: [...PROJECT_VIDEO_ASPECT_RATIOS, ''], videoResolution: PROJECT_VIDEO_RESOLUTIONS,
      videoDuration: [2, 15],
    };
    for (const [key, options] of Object.entries(choices)) {
      for (const value of options) {
        expect(validateAgentToolInput(schema, { settings: { generation: { [key]: value } } }).valid).toBe(true);
      }
    }
  });

  it('rejects local style-reference paths and arbitrary project setting fields', () => {
    const schema = getAgentTool('project_update_settings')!.inputSchema;

    expect(validateAgentToolInput(schema, {
      settings: {
        visualStyle: {
          styleReference: { filePath: 'C:\\private\\style.png' },
        },
      },
    })).toMatchObject({ valid: false });
    expect(validateAgentToolInput(schema, {
      settings: { unknownSetting: true },
    })).toMatchObject({ valid: false });
  });

  it('allows only closed global project creation and navigation tools without an active project', () => {
    useAppStore.setState({ currentProjectId: null });
    const global = { ...context(), projectId: MCP_SETTINGS_SCOPE_ID,
      conversationId: MCP_SETTINGS_CONVERSATION_ID, toolAllowlist: [...MCP_GLOBAL_TOOL_NAMES] };
    for (const id of ['project_list', 'project_get', 'project_create', 'project_open', 'project_switch']) {
      expect(getAgentTool(id)!.authorize!(global, { projectId: 'project-1' }).allowed).toBe(true);
      expect(getAgentTool(id)!.authorize!({ ...global, conversationId: 'mcp-control-forged' }, {}).allowed).toBe(false);
      expect(getAgentTool(id)!.authorize!({ ...global, toolAllowlist: [...global.toolAllowlist, 'project_delete'] }, {}).allowed).toBe(false);
    }
    expect(getAvailableAgentTools(global).map((tool) => tool.id)).toEqual([
      'project_list', 'project_get', 'project_create', 'project_open', 'project_switch',
    ]);
    expect(getAgentTool('project_delete')!.authorize!(global, {}).allowed).toBe(false);
  });

  it('returns complete pages and distinguishes startup loading from an empty list', async () => {
    const first = await getAgentTool('project_list')!.execute(context(), { limit: 1 });
    expect(JSON.parse(first.modelContent)).toMatchObject({ total: 2, returned: 1, hasMore: true, nextOffset: 1 });
    const last = await getAgentTool('project_list')!.execute(context(), { limit: 1, offset: 1 });
    expect(JSON.parse(last.modelContent)).toMatchObject({ returned: 1, hasMore: false, projects: [{ id: 'episode-1' }] });
    useAppStore.setState({ currentProjectId: null, projects: [], projectLoadStatus: 'loading' });
    expect(await getAgentTool('project_list')!.execute(context(), {})).toMatchObject({ errorCode: 'PROJECT_LIST_LOADING' });
    useAppStore.setState({ projectLoadStatus: 'error' });
    expect(await getAgentTool('project_list')!.execute(context(), {})).toMatchObject({ errorCode: 'PROJECT_LIST_UNAVAILABLE' });
    useAppStore.setState({ projectLoadStatus: 'ready' });
    expect(JSON.parse((await getAgentTool('project_list')!.execute(context(), {})).modelContent)).toMatchObject({ projects: [], total: 0 });
  });

  it('lists and reads projects without paths, snapshots or asset bodies', async () => {
    const list = await getAgentTool('project_list')!.execute(context(), {});
    const detail = await getAgentTool('project_get')!.execute(context(), {
      projectId: 'project-1',
    });

    expect(list.status).toBe('success');
    expect(JSON.parse(list.modelContent)).toEqual(expect.objectContaining({
      currentProjectId: 'project-1',
      projects: expect.arrayContaining([
        expect.objectContaining({ id: 'project-1', name: '主项目', current: true }),
        expect.objectContaining({ id: 'episode-1', parentId: 'project-1', episodeNo: 1 }),
      ]),
    }));
    expect(detail.status).toBe('success');
    expect(JSON.parse(detail.modelContent)).toMatchObject({
      id: 'project-1',
      settings: {
        visualStyle: {
          styleId: 'cinematic',
          styleName: '电影感',
          prompt: 'cinematic light',
          locked: true,
        },
        promptSuffixes: { image: '保持角色一致' },
      },
    });
    for (const content of [list.modelContent, detail.modelContent]) {
      expect(content).not.toContain('private-folder');
      expect(content).not.toContain('base64');
      expect(content).not.toContain('C:\\private');
      expect(content).not.toContain('asset://private-style');
      expect(content).not.toContain('不可在项目列表中泄露的正文');
    }
  });
});

describe('project write tools', () => {
  it('creates, renames and switches projects through existing Store actions', async () => {
    const createProject = vi.fn(async (name?: string) => {
      const project = { id: 'project-2', name: name ?? '新项目', createdAt: 5, updatedAt: 5 };
      useAppStore.setState((state) => ({ projects: [...state.projects, project], currentProjectId: project.id }));
      return project.id;
    });
    const renameProject = vi.fn(async (id: string, name: string) => {
      useAppStore.setState((state) => ({
        projects: state.projects.map((project) => project.id === id
          ? { ...project, name }
          : project),
      }));
      return true;
    });
    const switchProject = vi.fn(async (id: string) => {
      useAppStore.setState({ currentProjectId: id });
      return id;
    });
    useAppStore.setState({ createProject, renameProject, switchProject });

    const created = await getAgentTool('project_create')!.execute(context(), { name: '第二项目' });
    const renamed = await getAgentTool('project_rename')!.execute(context(), {
      projectId: 'project-2',
      name: '重命名项目',
    });
    const switched = await getAgentTool('project_switch')!.execute(context(), {
      projectId: 'episode-1',
    });

    expect(created.status).toBe('success');
    expect(createProject).toHaveBeenCalledWith('第二项目', { signal: expect.any(AbortSignal) });
    expect(renameProject).toHaveBeenCalledWith('project-2', '重命名项目');
    expect(renamed.status).toBe('success');
    expect(switchProject).toHaveBeenCalledWith('episode-1', { captureSnapshot: false, signal: expect.any(AbortSignal) });
    expect(switched.status).toBe('success');
    expect(useAppStore.getState().currentProjectId).toBe('episode-1');
  });

  it('rejects busy or cancelled project creation before calling the Store', async () => {
    const createProject = vi.fn(async () => undefined);
    useAppStore.setState({ currentProjectId: null, createProject });
    const create = getAgentTool('project_create')!;
    for (const busy of [
      { projectLoadStatus: 'loading' as const },
      { isCreatingProject: true },
      { isReturningToStartPage: true },
      { switchingProjectName: 'Other project' },
    ]) {
      useAppStore.setState({ projectLoadStatus: 'ready', isCreatingProject: false,
        isReturningToStartPage: false, switchingProjectName: null, ...busy });
      expect(await create.execute(context(), {})).toMatchObject({ errorCode: 'PROJECT_NAVIGATION_BUSY', retryable: false });
    }
    useAppStore.setState({ switchingProjectName: null, projectLoadStatus: 'error', projects: [] });
    expect(await create.execute(context(), {})).toMatchObject({ errorCode: 'PROJECT_LIST_UNAVAILABLE' });
    const controller = new AbortController(); controller.abort();
    expect(await create.execute({ ...context(), signal: controller.signal }, {}))
      .toMatchObject({ errorCode: 'PROJECT_CREATE_CANCELLED' });
    expect(createProject).not.toHaveBeenCalled();
  });

  it('reports cancelled, failed or superseded project creation without hiding the project library', async () => {
    const controller = new AbortController();
    const createProject = vi.fn(async () => undefined as string | undefined);
    useAppStore.setState({ currentProjectId: null, createProject, projectLibraryOpen: true });
    const create = getAgentTool('project_create')!;
    expect(await create.execute(context(), {})).toMatchObject({ errorCode: 'PROJECT_CREATE_FAILED' });
    createProject.mockRejectedValueOnce(new Error('C:\\private\\storage-error'));
    const failed = await create.execute(context(), {});
    expect(failed).toMatchObject({ errorCode: 'PROJECT_CREATE_FAILED' });
    expect(failed.modelContent).not.toContain('private');
    createProject.mockResolvedValueOnce('project-1');
    expect(await create.execute(context(), {})).toMatchObject({ errorCode: 'PROJECT_CREATE_FAILED' });
    createProject.mockImplementationOnce(async () => { controller.abort(); return 'project-1'; });
    expect(await create.execute({ ...context(), signal: controller.signal }, {}))
      .toMatchObject({ errorCode: 'PROJECT_CREATE_CANCELLED' });
    expect(useAppStore.getState().projectLibraryOpen).toBe(true);
  });

  it.each(['project_open', 'project_switch'])('opens a series first episode from startup with %s', async (id) => {
    const switchProject = vi.fn(async (target: string) => {
      useAppStore.setState({ currentProjectId: target, projectLoadStatus: 'ready' });
      return target;
    });
    useAppStore.setState({ currentProjectId: null, projectLibraryOpen: true, switchProject });
    const result = await getAgentTool(id)!.execute(context(), { projectId: 'project-1' });
    expect(result.status).toBe('success');
    expect(switchProject).toHaveBeenCalledWith('episode-1', expect.objectContaining({ captureSnapshot: false }));
    expect(JSON.parse(result.modelContent)).toMatchObject({ requestedProjectId: 'project-1', previousProjectId: null,
      currentProjectId: 'episode-1', alreadyOpen: false, project: { id: 'episode-1', parentId: 'project-1' } });
    expect(useAppStore.getState().projectLibraryOpen).toBe(false);
  });

  it('keeps the current episode and unsaved canvas when reopening the current series', async () => {
    const switchProject = vi.fn(async () => undefined);
    useAppStore.setState({ currentProjectId: 'episode-1', switchProject });
    const result = await getAgentTool('project_open')!.execute(context(), { projectId: 'project-1' });
    expect(JSON.parse(result.modelContent)).toMatchObject({ currentProjectId: 'episode-1', alreadyOpen: true });
    expect(switchProject).not.toHaveBeenCalled();
    const list = JSON.parse((await getAgentTool('project_list')!.execute(context(), {})).modelContent);
    expect(list.projects[0]).toMatchObject({ id: 'project-1', current: false, opened: true, openTargetId: 'episode-1' });
  });

  it('reports failed or superseded loads instead of success and leaves the project library open', async () => {
    const switchProject = vi.fn(async () => undefined);
    useAppStore.setState({ currentProjectId: null, switchProject, projectLibraryOpen: true });
    expect(await getAgentTool('project_open')!.execute(context(), { projectId: 'project-1' }))
      .toMatchObject({ status: 'error', errorCode: 'PROJECT_OPEN_FAILED', retryable: false });
    switchProject.mockImplementation(async () => { useAppStore.setState({ currentProjectId: 'another-project' }); return undefined; });
    expect(await getAgentTool('project_switch')!.execute(context(), { projectId: 'project-1' }))
      .toMatchObject({ status: 'error', errorCode: 'PROJECT_OPEN_FAILED' });
    expect(useAppStore.getState().projectLibraryOpen).toBe(true);
  });

  it('rejects missing targets, busy navigation and cancelled requests without switching', async () => {
    const switchProject = vi.fn(async () => undefined);
    useAppStore.setState({ switchProject });
    const open = getAgentTool('project_open')!;
    expect(await open.execute(context(), { projectId: 'missing' })).toMatchObject({ errorCode: 'PROJECT_NOT_FOUND' });
    useAppStore.setState({ switchingProjectName: 'Other project' });
    expect(await open.execute(context(), { projectId: 'project-1' })).toMatchObject({ errorCode: 'PROJECT_NAVIGATION_BUSY' });
    const controller = new AbortController(); controller.abort();
    expect(await open.execute({ ...context(), signal: controller.signal }, { projectId: 'project-1' }))
      .toMatchObject({ errorCode: 'PROJECT_OPEN_CANCELLED' });
    expect(switchProject).not.toHaveBeenCalled();
  });

  it('rejects an all-whitespace project name before calling the Store', async () => {
    const createProject = vi.fn(async () => 'should-not-run');
    useAppStore.setState({ createProject });

    const result = await getAgentTool('project_create')!.execute(context(), { name: '   ' });

    expect(result).toMatchObject({
      status: 'error',
      errorCode: 'PROJECT_NAME_REQUIRED',
    });
    expect(createProject).not.toHaveBeenCalled();
  });

  describe('项目设置的单次交付上下文', () => {
    const before: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1,
      runtimeEpoch: 'before', projectId: 'owner', projectEpoch: 7, canvasId: 'project-1',
      canvasEpoch: 4, canvasRevision: 3, episodeId: null };
    const after = { ...before, runtimeEpoch: 'after', projectEpoch: 8 };

    function save(from: CanvasContext, to: CanvasContext, options: {
      context?: Partial<AgentToolContext>; success?: boolean; episodeRevision?: number; switching?: boolean;
    } = {}) {
      const projects = (canvas: CanvasContext, episodeRevision: number) => useAppStore.getState().projects.map((item) =>
        item.id === canvas.canvasId ? { ...item, nativeView: { projectId: canvas.projectId, canvasId: item.id,
          episodeId: canvas.episodeId, episodeRevision, episodeContentRevision: 2 } } : item);
      useAppStore.setState({
        projects: projects(from, 5), projectExecutionContext: from,
        updateProjectSettings: async () => {
          useAppStore.setState({ projectExecutionContext: to, projects: projects(to, options.episodeRevision ?? 6),
            switchingProjectName: options.switching ? '其他项目' : null });
          return options.success ?? true;
        },
      });
      return getAgentTool('project_update_settings')!.execute({
        ...context(), projectScope: from, mcpSessionId: 'session', ...options.context,
      }, { settings: { modelAutoRouting: true } });
    }

    it('只将本次普通工程保存后的新版本交给宿主', async () => {
      const result = await save(before, after);
      expect(result.status).toBe('success');
      expect(result.projectSettingsDeliveryCanvas).toEqual(after);
      expect(result.projectSettingsDeliveryCanvas).not.toBe(after);
      expect(result.modelContent).not.toContain('runtimeEpoch');
      expect(result.modelContent).not.toContain('session');
      expect(before.projectEpoch).toBe(7);
    });

    it('分集设置只推进本集元数据版本，工程版本不变', async () => {
      const episode = { ...before, episodeId: 'episode-a' };
      const saved = { ...episode, runtimeEpoch: 'after' };
      expect((await save(episode, saved)).projectSettingsDeliveryCanvas).toEqual(saved);
      for (const revision of [5, 7]) {
        expect((await save(episode, saved, { episodeRevision: revision })).projectSettingsDeliveryCanvas).toBeUndefined();
      }
    });

    it.each([
      { runtimeEpoch: 'before' }, { runtimeEpoch: undefined }, { modelGeneration: 0 },
      { projectId: 'other' }, { projectEpoch: 7 }, { projectEpoch: 9 }, { canvasId: 'other' },
      { canvasEpoch: 5 }, { canvasRevision: 4 }, { episodeId: 'other' },
    ])('保存后身份或版本不符时不交接 %j', async (changed) => {
      const result = await save(before, { ...after, ...changed });
      expect(result.projectSettingsDeliveryCanvas).toBeUndefined();
    });

    it.each(['project', 'episode'] as const)('核对 %s 原请求和保存前活动画布，不改写原条件', async (kind) => {
      const project = { kind: 'project', schemaVersion: 2, modelGeneration: 1, projectId: before.projectId,
        projectEpoch: before.projectEpoch, runtimeEpoch: before.runtimeEpoch } as const;
      const expected = kind === 'project' ? project : { ...project, kind: 'episode' as const,
        episodeId: 'episode-a', episodeRevision: 5, episodeContentRevision: 2 };
      const from = { ...before, episodeId: kind === 'project' ? null : 'episode-a' };
      const to = { ...after, episodeId: from.episodeId, projectEpoch: from.episodeId ? from.projectEpoch : after.projectEpoch };
      const typed = { projectScope: expected, executionContext: expected };
      expect((await save(from, to, { context: typed })).projectSettingsDeliveryCanvas).toEqual(to);
      expect(typed.projectScope.runtimeEpoch).toBe('before');
      expect((await save(from, { ...to, canvasRevision: 4 }, { context: typed })).projectSettingsDeliveryCanvas).toBeUndefined();
      expect((await save(from, to, { context: { ...typed, projectScope: { ...expected, runtimeEpoch: 'stale' } } }))
        .projectSettingsDeliveryCanvas).toBeUndefined();
      if (expected.kind === 'episode') {
        expect((await save(from, to, { context: typed, episodeRevision: 7 })).projectSettingsDeliveryCanvas).toBeUndefined();
        const stale = { ...expected, episodeContentRevision: 1 };
        expect((await save(from, to, { context: { projectScope: stale, executionContext: stale } }))
          .projectSettingsDeliveryCanvas).toBeUndefined();
      }
    });

    it('原版本不再有效、普通对话、切换中、未换版本或保存失败都不交接', async () => {
      for (const overrides of [{ projectScope: { ...before, runtimeEpoch: 'stale' } },
        { executionContext: { ...before, canvasRevision: 1 } }, { conversationId: 'other' }, { mcpSessionId: undefined }]) {
        expect((await save(before, after, { context: overrides })).projectSettingsDeliveryCanvas).toBeUndefined();
      }
      expect((await save(before, after, { switching: true })).projectSettingsDeliveryCanvas).toBeUndefined();
      expect((await save(before, before)).projectSettingsDeliveryCanvas).toBeUndefined();
      const failed = await save(before, after, { success: false });
      expect(failed.status).toBe('error');
      expect(failed.projectSettingsDeliveryCanvas).toBeUndefined();
    });
  });

  function arrangeSavedSettings(initial: ProjectSettings) {
    useAppStore.setState((state) => ({
      projects: state.projects.map((item) => item.id === 'project-1' ? { ...item, settings: initial } : item),
      updateProjectSettings: async (settings) => {
        useAppStore.setState((current) => ({
          projects: current.projects.map((item) => item.id !== 'project-1' ? item : {
            ...item, settings: normalizeProjectSettings(settings),
          }),
        }));
        return true;
      },
    }));
  }

  it.each(['', '   ', ' general/text-new '])('returns the saved project settings after changing the text model to %j', async (text) => {
    arrangeSavedSettings({ ...useAppStore.getState().projects[0].settings, defaultModels: { text: 'general/old', image: 'general/keep' } });
    const result = await getAgentTool('project_update_settings')!.execute(context(), { settings: { defaultModels: { text } } });
    const reread = await getAgentTool('project_get')!.execute(context(), { projectId: 'project-1' });
    expect(result.status).toBe('success');
    const saved = JSON.parse(result.modelContent).settings;
    expect(saved).toEqual(JSON.parse(reread.modelContent).settings);
    expect(saved.defaultModels).toEqual({ image: 'general/keep', ...(text.trim() ? { text: text.trim() } : {}) });
    expect(result.modelContent).not.toContain('filePath');
  });

  it.each([
    { patch: { video: '新视频' }, expected: { video: '新视频' } },
    { patch: { audio: '' }, expected: { audio: undefined } },
    { patch: {}, expected: {} },
  ])('keeps legacy prompt suffixes outside a partial update: $patch', async ({ patch, expected }) => {
    const shared = { image: '旧后缀', text: '旧后缀', video: '旧后缀', audio: '旧后缀' };
    arrangeSavedSettings({ promptSuffix: '旧后缀' });
    const read = async () => JSON.parse((await getAgentTool('project_get')!.execute(context(), { projectId: 'project-1' })).modelContent);
    const before = await read();
    const result = await getAgentTool('project_update_settings')!.execute(context(), { settings: { promptSuffixes: patch } });
    expect(result.status).toBe('success');
    expect((await read()).settings.promptSuffixes).toEqual({ ...shared, ...expected });
    expect(before.settings.promptSuffixes).toEqual(shared);
    if ('audio' in patch) expect((await read()).settings.promptSuffixes).not.toHaveProperty('audio');
    if (!Object.keys(patch).length) expect(useAppStore.getState().projects[0].settings).toEqual({ promptSuffix: '旧后缀' });
  });

  it('does not reapply the old suffix to a previously cleared field', async () => {
    arrangeSavedSettings({ promptSuffix: '旧后缀', promptSuffixes: { image: '保留' } });
    const result = await getAgentTool('project_update_settings')!.execute(context(), { settings: { promptSuffixes: { text: '文字' } } });
    expect(JSON.parse(result.modelContent).settings.promptSuffixes).toStrictEqual({ image: '保留', text: '文字' });
  });

  it('deep-merges safe project settings and preserves private style reference state', async () => {
    const updateProjectSettings = vi.fn(async () => true);
    useAppStore.setState({ updateProjectSettings });

    const result = await getAgentTool('project_update_settings')!.execute(context(), {
      settings: {
        visualStyle: { locked: false },
        promptSuffixes: { video: '保持镜头运动连贯' },
        defaultModels: { image: 'apimart/gpt-image-2' },
        generation: { imageAspectRatio: '16:9', videoDuration: 8 },
      },
    });

    expect(result.status).toBe('success');
    expect(updateProjectSettings).toHaveBeenCalledWith({
      visualStyle: expect.objectContaining({
        styleId: 'cinematic',
        locked: false,
        styleReference: expect.objectContaining({ filePath: 'C:\\private\\style.png' }),
      }),
      promptSuffixes: {
        image: '保持角色一致',
        video: '保持镜头运动连贯',
      },
      defaultModels: { image: 'apimart/gpt-image-2' },
      generation: { imageAspectRatio: '16:9', videoDuration: 8 },
    });
  });

  it('saves the current project and permanently deletes an existing target', async () => {
    const saveCurrentProject = vi.fn(async () => 'project-1');
    const deleteProject = vi.fn(async (id: string) => {
      useAppStore.setState((state) => ({
        projects: state.projects.filter((project) => project.id !== id),
      }));
    });
    useAppStore.setState({ saveCurrentProject, deleteProject });

    const saved = await getAgentTool('project_save')!.execute(context(), {});
    const deleted = await getAgentTool('project_delete')!.execute(context(), {
      projectId: 'episode-1',
    });

    expect(saved.status).toBe('success');
    expect(saveCurrentProject).toHaveBeenCalledTimes(1);
    expect(deleted.status).toBe('success');
    expect(deleteProject).toHaveBeenCalledWith('episode-1');
    expect(useAppStore.getState().projects.some((project) => project.id === 'episode-1')).toBe(false);
  });
});
