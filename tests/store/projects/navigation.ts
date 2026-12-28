import { expect, it, vi } from 'vitest';
import { registerScriptWorkbenchAppClose } from '../../../src/services/scriptWorkbenchAppClose';
import * as chatHistory from '../../../src/services/chat/chatHistoryService';
import * as folderRegistry from '../../../src/services/projectStore/registryCache';
import * as folderProjects from '../../../src/services/projectStore/folderProjectRepository';
import type { BaseNodeData } from '../../../src/types';
import { useAppStore } from '../../../src/store/useAppStore';
import { subscribeManualProjectSaveSuccess } from '../../../src/store/store.projects';
import type { ProjectNavigationFixture } from '../projects.test';

export function registerProjectSwitchTests({
  fileMocks,
  nativeMocks,
  pollMocks,
  snapshotMocks,
  metadataMocks,
  seedNativeStandalone,
  openNativeStandalone,
}: ProjectNavigationFixture) {
  it.each(['return', 'switch', 'create', 'open'] as const)('keeps the project when a pending chat write fails during %s', async (action) => {
    const old = await openNativeStandalone(80, '原项目');
    const next = seedNativeStandalone(81, '新项目');
    const showToast = vi.fn();
    const save = vi.fn(async () => old.canvasId);
    const open = vi.spyOn(folderProjects, 'openExternalFolderProject').mockRejectedValue(new Error('不应打开'));
    const enabled = vi.spyOn(folderRegistry, 'isFolderStoreEnabled').mockReturnValue(action === 'open');
    let rejectWrite!: () => void;
    const writing = vi.spyOn(chatHistory, 'persistMessage').mockImplementationOnce(() => new Promise<void>((_, reject) => {
      rejectWrite = () => reject(new Error('模拟消息保存失败'));
    }));
    try {
      useAppStore.setState((state) => ({
        projects: [...state.projects, { id: next.canvasId, name: 'New', createdAt: 2, updatedAt: 2, nativeView: { projectId: next.projectId, canvasId: next.canvasId, episodeId: null } }],
        saveCurrentProject: save, saveCurrentProjectSilent: save, showToast,
      }));
      const state = useAppStore.getState();
      state.addMessage({ id: 'last', conversationId: 'control', role: 'assistant', status: 'done', content: '最后一条', timestamp: 1 });
      const leaving = action === 'return' ? state.returnToStartPage()
        : action === 'open' ? state.openExternalFolderProject({ mode: 'open', candidate: { candidateId: 'candidate' } })
        : action === 'create' ? state.createProject('其他') : state.switchProject(next.canvasId);
      await vi.advanceTimersByTimeAsync(100);
      rejectWrite();
      expect(await leaving).toBe(action === 'return' ? false : undefined);
      expect(save).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('失败'), 'error');
      expect(useAppStore.getState()).toMatchObject({
        currentProjectId: old.canvasId, switchingProjectName: null, isCreatingProject: false, isReturningToStartPage: false,
        messages: [expect.objectContaining({ id: 'last' })],
      });
    } finally {
      writing.mockRestore();
      enabled.mockRestore();
      open.mockRestore();
    }
  });

  it.each([true, false])('waits for a final reply queued during the project save (success=%s)', async (success) => {
    const old = await openNativeStandalone(84, '等待最终回复');
    let finish!: () => void;
    const writing = vi.spyOn(chatHistory, 'persistMessage').mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = () => success ? resolve() : reject(new Error('模拟最终回复保存失败'));
    }));
    const showToast = vi.fn();
    try {
      useAppStore.setState({
        showToast,
        messages: [{ id: 'streaming', conversationId: 'control', role: 'assistant', status: 'executing', content: '', timestamp: 1 }],
        saveCurrentProjectSilent: async () => {
          useAppStore.getState().updateMessage('streaming', { status: 'done', content: '最终回复' });
          return old.canvasId;
        },
      });
      const leaving = useAppStore.getState().returnToStartPage();
      await vi.advanceTimersByTimeAsync(100);
      const before = useAppStore.getState().currentProjectId;
      finish();
      expect(await leaving).toBe(success);
      expect(before).toBe(old.canvasId);
      expect(useAppStore.getState().currentProjectId).toBe(success ? null : old.canvasId);
      if (!success) expect(showToast).toHaveBeenCalledWith(expect.stringContaining('失败'), 'error');
    } finally { writing.mockRestore(); }
  });

  it.each([true, false])('checks cancellation again after saving a pending conversation (aborted=%s)', async (aborted) => {
    const old = await openNativeStandalone(82, '旧画布');
    const next = seedNativeStandalone(83, '目标画布');
    const save = vi.fn(async () => old.canvasId);
    useAppStore.setState((state) => ({
      projects: [...state.projects, { id: next.canvasId, name: 'New', createdAt: 2, updatedAt: 2, nativeView: { projectId: next.projectId, canvasId: next.canvasId, episodeId: null } }],
      saveCurrentProject: save,
    }));
    let finish!: () => void;
    const writing = vi.spyOn(chatHistory, 'saveConversation').mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    try {
      useAppStore.getState().createConversation(old.canvasId);
      expect(writing).toHaveBeenCalledWith(expect.objectContaining({ projectId: old.projectId }));
      const controller = new AbortController();
      const switching = useAppStore.getState().switchProject(next.canvasId, { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);
      if (aborted) controller.abort();
      const before = save.mock.calls.length;
      finish();
      expect(await switching).toBe(aborted ? undefined : next.canvasId);
      expect(before).toBe(0);
      expect(save).toHaveBeenCalledTimes(aborted ? 0 : 1);
      expect(useAppStore.getState().currentProjectId).toBe(aborted ? old.canvasId : next.canvasId);
    } finally { writing.mockRestore(); }
  });

  it('keeps unsaved canvas data and reports no opened project when saving before switching fails', async () => {
    const old = await openNativeStandalone(30, 'Old');
    const next = seedNativeStandalone(31, 'New');
    const showToast = vi.fn();
    const saveCurrentProject = vi.fn(async () => undefined);
    useAppStore.setState((state) => ({
      projects: [...state.projects, { id: next.canvasId, name: 'New', createdAt: 2, updatedAt: 2, nativeView: { projectId: next.projectId, canvasId: next.canvasId, episodeId: null } }],
      nodes: [{ id: 'unsaved', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: 'unsaved', type: 'ai-text' } }],
      saveCurrentProject,
      showToast,
    }));
    await expect(useAppStore.getState().switchProject(next.canvasId)).resolves.toBeUndefined();
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: old.canvasId, switchingProjectName: null });
    expect(useAppStore.getState().nodes.map((n) => n.id)).toEqual(['unsaved']);
    expect(showToast).toHaveBeenCalledWith('当前项目保存失败，已取消项目切换', 'error');
  });

  it('opens a saved project from startup and returns the actual opened id', async () => {
    const seeded = seedNativeStandalone(32, 'Startup');
    await useAppStore.getState().initFromDb();
    await expect(useAppStore.getState().switchProject(seeded.canvasId)).resolves.toBe(seeded.canvasId);
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: seeded.canvasId, projectLoadStatus: 'ready' });
    expect(nativeMocks.save).not.toHaveBeenCalled();
    expect(useAppStore.getState().loadConversationsForProject).toHaveBeenCalledWith(seeded.canvasId);
  });

  it.each(['取消切换', '读取失败', '新建失败', '文件夹失败', '重连失败', '等待中换画布', '等待中换工程', '新导航接管', '切换成功'] as const)(
    '目录连接恢复只处理被中断的原画布（%s）', async (scenario) => {
      const old = await openNativeStandalone(85, '原项目');
      const next = seedNativeStandalone(86, '目标项目');
      const showToast = vi.fn();
      useAppStore.setState((state) => ({
        projects: [...state.projects, { id: next.canvasId, name: '目标项目', createdAt: 2, updatedAt: 2,
          nativeView: { projectId: next.projectId, canvasId: next.canvasId, episodeId: null } }],
        saveCurrentProject: vi.fn(async () => old.canvasId), showToast,
      }));
      const controller = new AbortController();
      const enabled = vi.spyOn(folderRegistry, 'isFolderStoreEnabled').mockReturnValue(true);
      const registered = vi.spyOn(folderRegistry, 'isRegisteredFolderProject').mockReturnValue(true);
      const failure = new Error('读取目标工程失败');
      folderRegistry.setActiveFolderProjectId(old.projectId);
      const create = vi.spyOn(folderProjects, 'createFolderProject').mockImplementation(async ({ projectId }) => {
        folderRegistry.setActiveFolderProjectId(projectId!);
        throw failure;
      });
      const open = vi.spyOn(folderProjects, 'openExternalFolderProject').mockImplementation(async () => {
        folderRegistry.setActiveFolderProjectId(next.projectId);
        throw failure;
      });
      const defaultRead = nativeMocks.readView.getMockImplementation()!;
      nativeMocks.readView.mockImplementationOnce(async (id: string, canvasId?: string) => {
        folderRegistry.setActiveFolderProjectId(id);
        if (scenario === '新导航接管') {
          await useAppStore.getState().switchProject(old.canvasId);
          folderRegistry.setActiveFolderProjectId(old.projectId);
        } else if (scenario === '取消切换' || scenario === '重连失败') controller.abort();
        else if (scenario !== '切换成功') throw failure;
        return defaultRead(id, canvasId);
      });
      const reopened = vi.fn();
      const restore = vi.spyOn(folderProjects, 'activateRegisteredFolderProject').mockImplementation(async (id, assertCurrent) => {
        const state = useAppStore.getState();
        if (scenario === '等待中换画布') useAppStore.setState({ currentProjectId: next.canvasId });
        if (scenario === '等待中换工程') folderRegistry.setActiveFolderProjectId('other');
        assertCurrent?.();
        reopened(id, state.isCreatingProject || state.switchingProjectName !== null);
        if (scenario === '重连失败') throw new Error('磁盘离线');
        folderRegistry.setActiveFolderProjectId(id);
        return {
          entry: { projectId: id, rootPath: 'fixture', storageFormat: 'folder-v1', origin: 'managed',
            name: '原项目', kind: 'standalone', updatedAt: 1, lastOpenedAt: 1 },
          manifest: { format: 'ai-canvas-project', schemaVersion: 2, projectId: id, name: '原项目', kind: 'standalone', db: 'db', updatedAt: 1 },
        };
      });
      try {
        const state = useAppStore.getState();
        if (scenario === '新建失败') {
          const creating = state.createProject('另建');
          await vi.advanceTimersByTimeAsync(100);
          await expect(creating).resolves.toBeUndefined();
          expect(create).toHaveBeenCalledOnce();
        } else if (scenario === '文件夹失败') {
          await expect(state.openExternalFolderProject({ mode: 'open', candidate: { candidateId: 'folder' } })).rejects.toBe(failure);
        } else {
          await expect(state.switchProject(next.canvasId, { signal: controller.signal }))
            .resolves.toBe(scenario === '切换成功' ? next.canvasId : undefined);
        }
        expect(useAppStore.getState()).toMatchObject({ switchingProjectName: null, isCreatingProject: false });
        if (scenario === '切换成功' || scenario === '新导航接管') {
          expect(restore).not.toHaveBeenCalled();
          expect(useAppStore.getState().currentProjectId).toBe(scenario === '切换成功' ? next.canvasId : old.canvasId);
          return;
        }
        expect(restore).toHaveBeenCalledExactlyOnceWith(old.projectId, expect.any(Function));
        if (scenario === '等待中换工程' || scenario === '等待中换画布') {
          expect(reopened).not.toHaveBeenCalled();
          expect(folderRegistry.getActiveFolderProjectId()).toBe(scenario === '等待中换工程' ? 'other' : next.projectId);
          return;
        }
        expect(reopened).toHaveBeenCalledExactlyOnceWith(old.projectId, true);
        expect(useAppStore.getState().currentProjectId).toBe(old.canvasId);
        expect(folderRegistry.getActiveFolderProjectId()).toBe(scenario === '重连失败' ? next.projectId : old.projectId);
        if (scenario === '重连失败') expect(showToast).toHaveBeenCalledWith(expect.stringContaining('目录当前不可用'), 'error');
        if (scenario === '取消切换') expect(showToast).not.toHaveBeenCalled();
      } finally {
        folderRegistry.setActiveFolderProjectId(null);
        for (const mock of [enabled, registered, restore, open, create]) mock.mockRestore();
      }
    },
  );

  it('does not apply a project load after the navigation signal is cancelled and clears the overlay', async () => {
    const old = await openNativeStandalone(33, 'Old');
    const next = seedNativeStandalone(34, 'New');
    useAppStore.setState((state) => ({
      projects: [...state.projects, { id: next.canvasId, name: 'New', createdAt: 2, updatedAt: 2, nativeView: { projectId: next.projectId, canvasId: next.canvasId, episodeId: null } }],
      saveCurrentProject: vi.fn(async () => old.canvasId),
    }));
    const defaultRead = nativeMocks.readView.getMockImplementation()!;
    let finishLoad: (() => void) | undefined;
    nativeMocks.readView.mockImplementationOnce(async (projectId: string, canvasId?: string) => {
      await new Promise<void>((resolve) => { finishLoad = resolve; });
      return defaultRead(projectId, canvasId);
    });
    const controller = new AbortController();
    const pending = useAppStore.getState().switchProject(next.canvasId, { signal: controller.signal });
    await vi.waitFor(() => expect(finishLoad).toBeDefined());
    controller.abort();
    finishLoad?.();
    await expect(pending).resolves.toBeUndefined();
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: old.canvasId, switchingProjectName: null });
  });

  it('saves the current project before loading and isolates target project state', async () => {
    const old = await openNativeStandalone(35, 'Old project', {
      nodes: [{ id: 'old-node', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: 'Old node', type: 'ai-text' } }],
    });
    const next = seedNativeStandalone(36, 'New project', {
      nodes: [{ id: 'new-node', type: 'ai-text', position: { x: 10, y: 20 }, data: { label: 'New node', type: 'ai-text' } satisfies BaseNodeData }],
      settings: { visualStyle: { styleName: '完整记录风格' } },
    });
    const saveCurrentProject = vi.fn(async () => old.canvasId);
    const loadConversationsForProject = vi.fn(async () => undefined);
    const repairInterruptedForProject = vi.fn(async () => undefined);
    const loadAgentTasksForProject = vi.fn(async () => undefined);
    const loadProjectMemoriesForProject = vi.fn(async () => undefined);
    useAppStore.setState((state) => ({
      projects: [...state.projects, { id: next.canvasId, name: 'New project', createdAt: 2, updatedAt: 3, nativeView: { projectId: next.projectId, canvasId: next.canvasId, episodeId: null } }],
      history: [{ nodes: [], edges: [], groups: [] }],
      historyIndex: 0,
      saveCurrentProject,
      loadConversationsForProject,
      repairInterruptedForProject,
      loadAgentTasksForProject,
      loadProjectMemoriesForProject,
    }));

    await useAppStore.getState().switchProject(next.canvasId, { captureSnapshot: true });

    expect(snapshotMocks.captureCurrentCanvasSnapshot).toHaveBeenCalledTimes(1);
    expect(saveCurrentProject).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: next.canvasId, projectName: 'New project', history: [], historyIndex: -1,
    });
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['new-node']);
    expect(useAppStore.getState().projects.find((project) => project.id === next.canvasId)?.settings)
      .toEqual({ visualStyle: { styleName: '完整记录风格' } });
    expect(pollMocks.resumePendingTasks).toHaveBeenCalledWith(next.canvasId);
    expect(loadConversationsForProject).toHaveBeenCalledWith(next.canvasId);
    expect(repairInterruptedForProject).toHaveBeenCalledWith(next.canvasId);
    expect(loadAgentTasksForProject).toHaveBeenCalledWith(next.canvasId);
    expect(loadProjectMemoriesForProject).toHaveBeenCalledWith(next.projectId);
  });

  it('stores and persists a captured snapshot without serializing the canvas again', async () => {
    const opened = await openNativeStandalone(37, 'Preview project', {
      nodes: [{ id: 'preview-node', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', label: '正文保持' } }],
    });
    snapshotMocks.captureCurrentCanvasSnapshot.mockResolvedValue('data:image/webp;base64,PREVIEW_ONLY');

    expect(await useAppStore.getState().captureCurrentProjectSnapshot({ persistSnapshot: true })).toBe(opened.canvasId);
    expect(useAppStore.getState().projects.find((p) => p.id === opened.canvasId)?.snapshot).toBe('data:image/webp;base64,PREVIEW_ONLY');
    expect(nativeMocks.savePreview).toHaveBeenCalledWith(expect.objectContaining({
      projectId: opened.projectId, canvasId: opened.canvasId, snapshot: 'data:image/webp;base64,PREVIEW_ONLY',
    }));
    expect(nativeMocks.save).not.toHaveBeenCalled();

    // 状态不变时不重复截图
    await useAppStore.getState().captureCurrentProjectSnapshot();
    expect(snapshotMocks.captureCurrentCanvasSnapshot).toHaveBeenCalledTimes(1);
  });

  it('persists empty-canvas preview removal without a full project save', async () => {
    const opened = await openNativeStandalone(38, 'Empty project', { snapshot: 'data:image/webp;base64,OLD' });
    expect(await useAppStore.getState().captureCurrentProjectSnapshot({ persistSnapshot: true })).toBe(opened.canvasId);
    expect(useAppStore.getState().projects.find((p) => p.id === opened.canvasId)?.snapshot).toBeUndefined();
    expect(nativeMocks.savePreview).toHaveBeenCalledWith(expect.objectContaining({
      projectId: opened.projectId, canvasId: opened.canvasId, snapshot: undefined,
    }));
    expect(snapshotMocks.captureCurrentCanvasSnapshot).not.toHaveBeenCalled();
    expect(nativeMocks.save).not.toHaveBeenCalled();
  });

  it('recaptures when the canvas size changes without changing its transform', async () => {
    let width = 800;
    vi.stubGlobal('document', { querySelector: (selector: string) => (
      selector === '.react-flow'
        ? { getBoundingClientRect: () => ({ width, height: 450 }) }
        : { style: { transform: 'translate(0px, 0px) scale(1)' } }
    ) });
    await openNativeStandalone(39, 'Resized', {
      nodes: [{ id: 'text', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', label: '文字' } }],
    });
    snapshotMocks.captureCurrentCanvasSnapshot.mockResolvedValue('data:image/webp;base64,RESIZED');
    try {
      await useAppStore.getState().captureCurrentProjectSnapshot();
      width = 1_200;
      await useAppStore.getState().captureCurrentProjectSnapshot();
      expect(snapshotMocks.captureCurrentCanvasSnapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not switch when the target project is unknown', async () => {
    const old = await openNativeStandalone(40, 'Old project');
    pollMocks.resumePendingTasks.mockClear();
    await useAppStore.getState().switchProject('missing-project');
    expect(useAppStore.getState().currentProjectId).toBe(old.canvasId);
    expect(pollMocks.resumePendingTasks).not.toHaveBeenCalled();
  });

  it('keeps the latest project selection when an earlier load finishes last', async () => {
    const old = await openNativeStandalone(41, 'Project A');
    const b = seedNativeStandalone(42, 'Project B', {
      nodes: [{ id: 'node-b', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: 'Node B', type: 'ai-text' } }],
    });
    const c = seedNativeStandalone(43, 'Project C', {
      nodes: [{ id: 'node-c', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: 'Node C', type: 'ai-text' } }],
    });
    useAppStore.setState((state) => ({
      projects: [
        ...state.projects,
        { id: b.canvasId, name: 'Project B', createdAt: 2, updatedAt: 2, nativeView: { projectId: b.projectId, canvasId: b.canvasId, episodeId: null } },
        { id: c.canvasId, name: 'Project C', createdAt: 3, updatedAt: 3, nativeView: { projectId: c.projectId, canvasId: c.canvasId, episodeId: null } },
      ],
      saveCurrentProject: vi.fn(async () => old.canvasId),
    }));
    const defaultRead = nativeMocks.readView.getMockImplementation()!;
    const pendingLoads = new Map<string, () => void>();
    nativeMocks.readView.mockImplementation(async (projectId: string, canvasId?: string) => {
      await new Promise<void>((resolve) => { pendingLoads.set(projectId, resolve); });
      return defaultRead(projectId, canvasId);
    });

    const switchToB = useAppStore.getState().switchProject(b.canvasId);
    await vi.waitFor(() => expect(pendingLoads.has(b.projectId)).toBe(true));
    expect(useAppStore.getState().switchingProjectName).toBe('Project B');

    const switchToC = useAppStore.getState().switchProject(c.canvasId);
    await vi.waitFor(() => expect(pendingLoads.has(c.projectId)).toBe(true));
    expect(useAppStore.getState().switchingProjectName).toBe('Project C');

    pendingLoads.get(c.projectId)?.();
    await switchToC;
    expect(useAppStore.getState().switchingProjectName).toBeNull();

    pendingLoads.get(b.projectId)?.();
    await switchToB;
    expect(useAppStore.getState().currentProjectId).toBe(c.canvasId);
    expect(useAppStore.getState().nodes.map((node) => node.id)).toEqual(['node-c']);
    expect(useAppStore.getState().switchingProjectName).toBeNull();
  });

  it('keeps the project visible and polling recoverable when logical deletion fails', async () => {
    const old = await openNativeStandalone(44, 'Old project');
    const showToast = vi.fn();
    nativeMocks.deleteProject.mockRejectedValueOnce(new Error('indexeddb unavailable'));
    useAppStore.setState({ showToast });

    await useAppStore.getState().deleteProject(old.canvasId);
    expect(useAppStore.getState().projects.map((project) => project.id)).toEqual([old.canvasId]);
    expect(fileMocks.deleteProjectDataDir).not.toHaveBeenCalled();
    expect(pollMocks.stopPollingForDeletedProjects).not.toHaveBeenCalled();
  });

  it('唯一的真实项目也可以叫默认画布，删除后回到空列表', async () => {
    const opened = await openNativeStandalone(45, '默认画布');
    await useAppStore.getState().deleteProject(opened.canvasId);
    expect(nativeMocks.deleteProject).toHaveBeenCalledOnce();
    expect(metadataMocks.deleteProjectAuxiliaryDomainData).toHaveBeenCalledWith([opened.projectId, opened.canvasId]);
    expect(useAppStore.getState()).toMatchObject({ projects: [], currentProjectId: null, projectLoadStatus: 'ready' });
  });

  it.each(['loading', 'ready'] as const)('在 %s 状态下保留启动占位项，跳过持久化删除', async (status) => {
    const placeholder = { id: 'default', name: '默认画布', createdAt: 1, updatedAt: 1 };
    useAppStore.setState({ projects: [placeholder], currentProjectId: null, projectLoadStatus: status });
    await useAppStore.getState().deleteProject(placeholder.id);
    expect(useAppStore.getState().projects).toEqual([placeholder]);
    expect(nativeMocks.deleteProject).not.toHaveBeenCalled();
  });

  it('blocks persistence when the current project did not load successfully', async () => {
    await openNativeStandalone(46, 'Broken');
    const showToast = vi.fn();
    useAppStore.setState({ projectLoadStatus: 'error', showToast });

    await expect(useAppStore.getState().saveCurrentProjectSilent()).resolves.toBeUndefined();
    await expect(useAppStore.getState().saveCurrentProject()).resolves.toBeUndefined();
    expect(nativeMocks.save).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('项目加载失败，已阻止空画布覆盖原数据'), 'error');
    expect(showToast).toHaveBeenCalledWith('项目尚未成功加载，已阻止覆盖保存', 'error');
  });

  it('only a successful manual save notifies the automatic-save recovery host', async () => {
    const opened = await openNativeStandalone(47, 'A');
    useAppStore.setState({ showToast: vi.fn() });
    const saved = vi.fn();
    const unsubscribe = subscribeManualProjectSaveSuccess(saved);
    try {
      nativeMocks.save.mockRejectedValueOnce(new Error('disk full'));
      useAppStore.setState({ nodes: [{ id: 'n1', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', label: 'n1' } }] });
      expect(await useAppStore.getState().saveCurrentProject()).toBeUndefined();
      expect(saved).not.toHaveBeenCalled();
      expect(await useAppStore.getState().saveCurrentProjectSilent()).toBe(opened.canvasId);
      expect(saved).not.toHaveBeenCalled();
      expect(await useAppStore.getState().saveCurrentProject()).toBe(opened.canvasId);
      expect(saved).toHaveBeenCalledExactlyOnceWith(opened.canvasId);
      unsubscribe();
      await useAppStore.getState().saveCurrentProject();
      expect(saved).toHaveBeenCalledOnce();
    } finally { unsubscribe(); }
  });

  it('keeps warning while auto-save stays broken, and clears the failure after a success', async () => {
    const opened = await openNativeStandalone(48, 'A');
    const showToast = vi.fn();
    const defaultSave = nativeMocks.save.getMockImplementation()!;
    nativeMocks.save.mockRejectedValue(new Error('write failed: No space left on device'));
    useAppStore.setState({
      nodes: [{ id: 'n1', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', label: 'n1' } }],
      showToast,
    });

    await expect(useAppStore.getState().saveCurrentProjectSilent()).resolves.toBeUndefined();
    expect(useAppStore.getState().autoSaveFailure).toMatchObject({ kind: 'disk-full', count: 1 });
    expect(showToast).toHaveBeenCalledTimes(1);

    await useAppStore.getState().saveCurrentProjectSilent();
    expect(useAppStore.getState().autoSaveFailure).toMatchObject({ count: 2 });
    expect(showToast).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61_000);
    await useAppStore.getState().saveCurrentProjectSilent();
    expect(showToast).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('自动保存已连续失败 3 次'), 'error');

    nativeMocks.save.mockImplementation(defaultSave);
    await expect(useAppStore.getState().saveCurrentProjectSilent()).resolves.toBe(opened.canvasId);
    expect(useAppStore.getState().autoSaveFailure).toBeNull();
  });

  it('restores the last successfully opened project instead of the newest saved project', async () => {
    seedNativeStandalone(49, 'Newest', { updatedAt: 20 });
    const remembered = seedNativeStandalone(50, 'Remembered', {
      updatedAt: 10,
      nodes: [{ id: 'remembered-node', type: 'ai-text', position: { x: 3, y: 4 }, data: { label: 'Remembered node', type: 'ai-text' } }],
      settings: { visualStyle: { styleName: '完整记录风格' } },
    });
    useAppStore.setState({ config: { ...useAppStore.getState().config, startupView: 'last-project' } });
    metadataMocks.getLastActiveProjectId.mockResolvedValue(remembered.canvasId);

    await useAppStore.getState().initFromDb();

    expect(useAppStore.getState()).toMatchObject({ currentProjectId: remembered.canvasId, projectLoadStatus: 'ready' });
    expect(useAppStore.getState().nodes.map((node) => node.id)).toEqual(['remembered-node']);
    expect(useAppStore.getState().projects.find((p) => p.id === remembered.canvasId)?.settings)
      .toEqual({ visualStyle: { styleName: '完整记录风格' } });
    expect(metadataMocks.setLastActiveProjectId).toHaveBeenCalledWith(remembered.canvasId);
  });

  it('does not create or save an empty project when startup loading fails', async () => {
    const showToast = vi.fn();
    nativeMocks.listCatalog.mockRejectedValueOnce(new Error('indexeddb unavailable'));
    const placeholder = { id: 'default', name: '默认画布', createdAt: 1, updatedAt: 1 };
    useAppStore.setState({ projects: [placeholder], showToast });

    await useAppStore.getState().initFromDb();

    expect(useAppStore.getState()).toMatchObject({ currentProjectId: null, projectLoadStatus: 'error' });
    expect(nativeMocks.save).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('项目数据读取失败，未创建空项目', 'error');

    await useAppStore.getState().deleteProject(placeholder.id);
    expect(useAppStore.getState()).toMatchObject({ projects: [], currentProjectId: null, projectLoadStatus: 'error' });
    expect(nativeMocks.deleteProject).not.toHaveBeenCalled();
  });

  it('starts at the project list without reading canvas data or resuming generation', async () => {
    const first = seedNativeStandalone(51, '列表项目', { updatedAt: 2 });
    const second = seedNativeStandalone(52, '其他项目', { updatedAt: 1 });
    useAppStore.setState({ config: { ...useAppStore.getState().config, startupView: 'project-library' } });

    await useAppStore.getState().initFromDb();

    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: null, projectName: '', projectLoadStatus: 'ready', nodes: [], edges: [], groups: [],
    });
    expect(useAppStore.getState().projects.map((project) => project.id)).toEqual([first.canvasId, second.canvasId]);
    expect(nativeMocks.readView).not.toHaveBeenCalled();
    expect(pollMocks.resumePendingTasks).not.toHaveBeenCalled();
    expect(metadataMocks.getLastActiveProjectId).not.toHaveBeenCalled();
    expect(useAppStore.getState().repairInterruptedAgentTasksForProject).toHaveBeenCalledWith(first.canvasId);
    expect(useAppStore.getState().repairInterruptedAgentTasksForProject).toHaveBeenCalledWith(second.canvasId);

    await useAppStore.getState().switchProject(first.canvasId);
    expect(useAppStore.getState().currentProjectId).toBe(first.canvasId);
  });

  it('keeps an empty startup list without creating a default canvas', async () => {
    useAppStore.setState({ config: { ...useAppStore.getState().config, startupView: 'project-library' } });
    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState()).toMatchObject({ projects: [], currentProjectId: null, projectLoadStatus: 'ready' });
    expect(nativeMocks.create).not.toHaveBeenCalled();
    expect(metadataMocks.setLastActiveProjectId).not.toHaveBeenCalled();
  });
}

export function registerStartupNavigationTests({
  nativeMocks,
  snapshotMocks,
  openNativeStandalone,
}: ProjectNavigationFixture) {
  async function openProject(seed = 70) {
    const opened = await openNativeStandalone(seed, 'Logo 项目', {
      nodes: [{ id: 'text', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: '已编辑内容' } as BaseNodeData }],
    });
    useAppStore.setState({
      selectedNodeIds: ['text'], assetsPanelOpen: true, chatOpen: true,
      activeNodeId: 'text', projectLibraryOpen: true,
    });
    return opened;
  }

  it.each([false, true])('waits for the workbench before saving or leaving the canvas (%s)', async (confirmed) => {
    const opened = await openProject(71);
    useAppStore.getState().updateNodeDataTransient('text', { label: '改动' });
    let finishWorkbench!: (allowed: boolean) => void;
    const prepare = vi.fn(() => new Promise<boolean>((resolve) => { finishWorkbench = resolve; }));
    const unregister = registerScriptWorkbenchAppClose(prepare);
    try {
      const returning = useAppStore.getState().returnToStartPage();
      expect(prepare).toHaveBeenCalledWith('start');
      expect(useAppStore.getState()).toMatchObject({ currentProjectId: opened.canvasId, isReturningToStartPage: false });
      expect(nativeMocks.save).not.toHaveBeenCalled();
      finishWorkbench(confirmed);
      expect(await returning).toBe(confirmed);
      expect(useAppStore.getState().currentProjectId).toBe(confirmed ? null : opened.canvasId);
      expect(nativeMocks.save).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    } finally { unregister(); }
  });

  it('returns after saving even when thumbnail encoding remains pending', async () => {
    const opened = await openProject(72);
    useAppStore.getState().updateNodeDataTransient('text', { label: '改动' });
    let finishSnapshot!: (snapshot: string) => void;
    snapshotMocks.captureCurrentCanvasSnapshot.mockReturnValue(new Promise((resolve) => { finishSnapshot = resolve; }));

    expect(await useAppStore.getState().returnToStartPage()).toBe(true);
    expect(useAppStore.getState().currentProjectId).toBeNull();
    expect(nativeMocks.save).toHaveBeenCalledOnce();

    finishSnapshot('data:image/webp;base64,LATE_PREVIEW');
    await vi.advanceTimersByTimeAsync(0);
    expect(nativeMocks.savePreview).toHaveBeenCalledWith(expect.objectContaining({
      projectId: opened.projectId, canvasId: opened.canvasId, snapshot: 'data:image/webp;base64,LATE_PREVIEW',
    }));
  });

  it('drops an older thumbnail that completes after a newer capture and project departure', async () => {
    const opened = await openProject(73);
    let finishOld!: (snapshot: string) => void;
    let finishNew!: (snapshot: string) => void;
    snapshotMocks.captureCurrentCanvasSnapshot
      .mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { finishNew = resolve; }));
    const older = useAppStore.getState().captureCurrentProjectSnapshot({ allowProjectChange: true, persistSnapshot: true });
    useAppStore.getState().updateNodeDataTransient('text', { label: '新的内容' });
    const newer = useAppStore.getState().captureCurrentProjectSnapshot({ allowProjectChange: true, persistSnapshot: true });
    useAppStore.setState({ currentProjectId: null, nodes: [], edges: [] });

    finishNew('data:image/webp;base64,NEW');
    await newer;
    finishOld('data:image/webp;base64,OLD');
    expect(await older).toBeUndefined();
    expect(nativeMocks.savePreview).toHaveBeenCalledOnce();
    expect(nativeMocks.savePreview).toHaveBeenCalledWith(expect.objectContaining({
      canvasId: opened.canvasId, snapshot: 'data:image/webp;base64,NEW',
    }));
  });

  it('does not wait forever for a suspended animation frame before returning', async () => {
    await openProject(74);
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    try {
      const returning = useAppStore.getState().returnToStartPage();
      await vi.advanceTimersByTimeAsync(100);
      expect(await returning).toBe(true);
      expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('waits for saving before leaving the canvas and keeps the project available to reopen', async () => {
    const opened = await openProject(75);
    const defaultSave = nativeMocks.save.getMockImplementation()!;
    let finishSave!: () => void;
    nativeMocks.save.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { finishSave = resolve; });
      return defaultSave(input);
    });
    useAppStore.getState().updateNodeDataTransient('text', { label: '待保存内容' });
    const pending = useAppStore.getState().returnToStartPage();
    await vi.waitFor(() => expect(finishSave).toBeDefined());
    expect(useAppStore.getState().currentProjectId).toBe(opened.canvasId);
    expect(useAppStore.getState().isReturningToStartPage).toBe(true);
    finishSave();
    expect(await pending).toBe(true);
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: null, projectLoadStatus: 'ready', nodes: [], edges: [], groups: [],
      selectedNodeIds: [], activeNodeId: null, assetsPanelOpen: false, chatOpen: false,
      projectLibraryOpen: false, isReturningToStartPage: false,
    });
    await useAppStore.getState().switchProject(opened.canvasId);
    expect(useAppStore.getState().currentProjectId).toBe(opened.canvasId);
  });

  it.each(['added', 'completed'] as const)('keeps MCP media %s during an in-flight return save', async (change) => {
    const opened = await openProject(76);
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    const media = {
      id: 'mcp-image', type: 'source-image', position: { x: 300, y: 0 },
      data: { label: 'MCP 图片', type: 'source-image', status: 'loading' } as BaseNodeData,
    };
    if (change === 'completed') useAppStore.getState().addNodes([media]);
    else useAppStore.getState().updateNodeDataTransient('text', { label: '先改文字' });
    const defaultSave = nativeMocks.save.getMockImplementation()!;
    let finishSave!: () => void;
    nativeMocks.save.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { finishSave = resolve; });
      return defaultSave(input);
    });
    const pending = useAppStore.getState().returnToStartPage();
    await vi.waitFor(() => expect(finishSave).toBeDefined());

    const result: Partial<BaseNodeData> = {
      status: 'success', filePath: 'project-dir/mcp.png', imageUrl: 'asset://project-dir/mcp.png',
    };
    if (change === 'added') useAppStore.getState().addNodes([{ ...media, data: { ...media.data, ...result } }]);
    else useAppStore.getState().updateNodeDataTransient(media.id, result);
    finishSave();

    expect(await pending).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: opened.canvasId, isReturningToStartPage: false,
      nodes: expect.arrayContaining([expect.objectContaining({ id: media.id, data: expect.objectContaining(result) })]),
    });
    expect(showToast).toHaveBeenCalledWith('保存期间画布有新变化，已保留当前项目，请稍后再返回启动页', 'error');

    expect(await useAppStore.getState().returnToStartPage()).toBe(true);
    expect(useAppStore.getState().autoSaveFailure).toBeNull();
  });

  it('keeps the current canvas when saving fails', async () => {
    const opened = await openProject(77);
    useAppStore.getState().updateNodeDataTransient('text', { label: '改动' });
    nativeMocks.save.mockRejectedValueOnce(new Error('Save unavailable'));
    expect(await useAppStore.getState().returnToStartPage()).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: opened.canvasId,
      nodes: [expect.objectContaining({ id: 'text' })],
      isReturningToStartPage: false,
    });
  });

  it('leaves an unready project intact', async () => {
    const opened = await openProject(78);
    useAppStore.setState({ projectLoadStatus: 'error' });
    expect(await useAppStore.getState().returnToStartPage()).toBe(false);
    expect(nativeMocks.save).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentProjectId).toBe(opened.canvasId);
  });
}
