import { describe, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../../src/types';
import { trackCanvasMediaImport } from '../../../src/services/canvasDerivationGuard';
import { executeCommand } from '../../../src/services/chat/commandRegistry';
import { useAppStore } from '../../../src/store/useAppStore';
import { confirmAction } from '../../../src/services/confirmDialog';
import type { HistoryFixture } from '../history.test';

export function registerCanvasDeletionTests({ fileMocks, nodeExitMocks, node, groupNode }: HistoryFixture) {
  function holdExit() {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    nodeExitMocks.playNodeExit.mockReturnValueOnce(pending);
    return async () => { finish(); await pending; await Promise.resolve(); };
  }

  it('撤销删除已生成的图片时使用实际删除前的产物而非同结构空快照', async () => {
    const pending = { ...node('generated', { type: 'ai-image', status: 'loading' }), type: 'ai-image' };
    const data = { status: 'success' as const, imageUrl: 'asset://localhost/generated.png', filePath: 'project/generated.png',
      relativePath: 'generated.png', artifactId: 'native-media-12345678-9012-4567-8901-234567890123',
      nativeRootImage: { sha256: 'a'.repeat(64), bytes: 12 } };
    const delivered = { ...pending, data: { ...pending.data, ...data } };
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [delivered], selectedNodeIds: [delivered.id],
      history: [{ nodes: [pending], edges: [], groups: [] }], historyIndex: 0 });
    const finish = holdExit();
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    await finish();
    expect(useAppStore.getState().nodes).toEqual([]);
    expect(useAppStore.getState().history).toHaveLength(1);
    expect(fileMocks.deleteNodeFiles.mock.calls[0]?.[0]).toEqual([]);
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    expect(useAppStore.getState().nodes[0].data).toMatchObject(data);
    expect(fileMocks.restoreUndoTrashForHistory).toHaveBeenCalledWith(data.filePath, 'project-1');
    await expect(useAppStore.getState().redo()).resolves.toBe(true);
    expect(useAppStore.getState().nodes).toEqual([]);
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    expect(useAppStore.getState().nodes[0].data).toMatchObject(data);
  });

  it('生成视频单删暂存，撤销使用交付快照，重做重新核验，恢复冲突不前移历史', async () => {
    const trash = await import('../../../src/services/fs/trash');
    const staged = vi.mocked(trash.stageDeletedNativeGeneratedMedia);
    const restored = vi.mocked(trash.restoreNativeGeneratedMediaFromTrash);
    const projectId = 'p2-' + crypto.randomUUID(), canvasId = 'c2-' + crypto.randomUUID();
    const artifactId = 'native-media-' + crypto.randomUUID();
    const pending = { ...node('video', { type: 'ai-video', status: 'loading' }), type: 'ai-video' };
    const data = { ...pending.data, status: 'success' as const, artifactId, storageRootRef: 'r2-' + crypto.randomUUID(),
      filePath: 'project/生成视频_3.mp4', relativePath: '生成视频_3.mp4', nativeRootVideo: { sha256: 'a'.repeat(64), bytes: 280934 } };
    const delivered = { ...pending, data };
    useAppStore.setState({ currentProjectId: canvasId, nodes: [delivered], selectedNodeIds: [delivered.id],
      history: [{ nodes: [pending], edges: [], groups: [] }], historyIndex: 0,
      projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'fixture', projectId,
        projectEpoch: 0, canvasId, canvasRevision: 0, canvasEpoch: 0, episodeId: null } });
    const finish = holdExit();
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    expect(staged).not.toHaveBeenCalled();
    await finish();
    await nodeExitMocks.waitForPendingNodeExits();
    expect(fileMocks.deleteNodeFiles.mock.calls[0]?.[0]).toEqual([]);
    expect(staged).toHaveBeenCalledTimes(1);
    expect(staged.mock.calls[0][1]).toMatchObject({ id: delivered.id, data: { artifactId } });
    expect(useAppStore.getState().nodes).toEqual([]);
    restored.mockRejectedValueOnce(new Error('occupied'));
    const index = useAppStore.getState().historyIndex;
    await expect(useAppStore.getState().undo()).resolves.toBe(false);
    expect(useAppStore.getState().historyIndex).toBe(index);
    expect(useAppStore.getState().nodes).toEqual([]);
    restored.mockImplementationOnce(async () => { expect(useAppStore.getState().nodes).toEqual([]); return true; });
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    expect(restored).toHaveBeenLastCalledWith(expect.any(Function), artifactId, expect.any(Function), data.relativePath);
    expect(useAppStore.getState().nodes[0].data).toMatchObject(data);
    await expect(useAppStore.getState().redo()).resolves.toBe(true);
    expect(staged).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().nodes).toEqual([]);
  });

  it('单张已登记生成图片删除后暂存，撤销先恢复文件再显示节点，重做再暂存', async () => {
    const trash = await import('../../../src/services/fs/trash');
    const staged = vi.mocked(trash.stageDeletedNativeGeneratedMedia);
    const restored = vi.mocked(trash.restoreNativeGeneratedMediaFromTrash);
    const projectId = 'p2-12345678-9012-4567-8901-234567890123', canvasId = 'c2-22345678-9012-4567-8901-234567890123';
    const delivered = { ...node('generated', { type: 'ai-image', status: 'success', imageUrl: 'project/ready.png',
      filePath: 'project/ready.png', relativePath: 'ready.png', artifactId: 'native-media-12345678-9012-4567-8901-234567890123',
      nativeRootImage: { sha256: 'a'.repeat(64), bytes: 12 } }), type: 'ai-image' };
    useAppStore.setState({ currentProjectId: canvasId, nodes: [delivered], selectedNodeIds: [delivered.id],
      projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'fixture', projectId,
        projectEpoch: 0, canvasId, canvasRevision: 0, canvasEpoch: 0, episodeId: null } });
    restored.mockImplementationOnce(async () => { expect(useAppStore.getState().nodes).toEqual([]); return true; });
    const finish = holdExit();
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    await finish();
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    expect(staged).toHaveBeenCalledTimes(1);
    expect(restored).toHaveBeenCalledTimes(1);
    expect(restored).toHaveBeenCalledWith(expect.any(Function), delivered.data.artifactId, expect.any(Function), 'ready.png');
    expect(useAppStore.getState().nodes[0].data.artifactId).toBe(delivered.data.artifactId);
    await expect(useAppStore.getState().redo()).resolves.toBe(true);
    expect(staged).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().nodes).toEqual([]);
  });

  it('有明确的当前画布图片连线时先显示影响，取消或确认过期不改动，确认只移除选中的图片与连线', async () => {
    const confirm = vi.mocked(confirmAction);
    const projectId = 'p2-12345678-9012-4567-8901-234567890123', canvasId = 'c2-22345678-9012-4567-8901-234567890123';
    const image = { ...node('generated', { type: 'ai-image', status: 'success', relativePath: 'ready.png',
      artifactId: 'native-media-12345678-9012-4567-8901-234567890123', nativeRootImage: { sha256: 'a'.repeat(64), bytes: 12 } }), type: 'ai-image' };
    const target = node('target', { label: '首镜图片参考' });
    const edge = { id: 'image-reference', source: image.id, target: target.id };
    useAppStore.setState({ currentProjectId: canvasId, nodes: [image, target], edges: [edge], selectedNodeIds: [image.id],
      projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'fixture', projectId,
        projectEpoch: 0, canvasId, canvasRevision: 0, canvasEpoch: 0, episodeId: null } });
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    await Promise.resolve();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('首镜图片参考'), expect.objectContaining({ cancelLabel: '取消' }));
    expect(useAppStore.getState().edges).toEqual([edge]);
    let settle!: (confirmed: boolean) => void;
    confirm.mockReturnValueOnce(new Promise<boolean>((resolve) => { settle = resolve; }));
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    useAppStore.setState({ edges: [edge, { id: 'new-link', source: image.id, target: target.id }] });
    settle(true);
    await Promise.resolve();
    expect(useAppStore.getState().nodes).toHaveLength(2);
    useAppStore.setState({ edges: [edge] });
    confirm.mockResolvedValueOnce(true);
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    await vi.waitFor(() => expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual([target.id]));
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual([target.id]);
    expect(useAppStore.getState().edges).toEqual([]);
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    expect(useAppStore.getState().edges).toMatchObject([edge]);
  });

  it('直接撤销仍在复制的拖入节点，重做得到已落盘的图片', async () => {
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [] });
    useAppStore.getState().addNode(node('import', { status: 'loading' }));
    let finish!: () => void;
    const work = new Promise<void>((resolve) => { finish = resolve; }).then(() =>
      useAppStore.getState().updateNodeDataTransient('import', { filePath: 'project/ready.png', status: 'success' }));
    void trackCanvasMediaImport('project-1', work, 'import');
    const undo = useAppStore.getState().undo();
    await vi.waitFor(() => expect(fileMocks.waitForPendingNodeFileDeletions).toHaveBeenCalled());
    await Promise.resolve();
    expect(useAppStore.getState().nodes).toHaveLength(1);
    finish();
    await expect(undo).resolves.toBe(true);
    expect(useAppStore.getState().nodes).toHaveLength(0);
    await expect(useAppStore.getState().redo()).resolves.toBe(true);
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'success', filePath: 'project/ready.png' });
  });

  it.each(['project', 'history'])('等待导入时切换目标或产生新历史会取消原撤销（%s）', async (change) => {
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [] });
    useAppStore.getState().addNode(node('import', { status: 'loading' }));
    let finish!: () => void;
    void trackCanvasMediaImport('project-1', new Promise<void>((resolve) => { finish = resolve; }), 'import');
    try {
      const undo = useAppStore.getState().undo();
      await vi.waitFor(() => expect(fileMocks.waitForPendingNodeFileDeletions).toHaveBeenCalled());
      await Promise.resolve();
      if (change === 'project') useAppStore.setState({ currentProjectId: 'project-2' });
      else useAppStore.getState().addNode(node('new'));
      await expect(undo).resolves.toBe(false);
      expect(useAppStore.getState().nodes.map(({ id }) => id)).toContain('import');
    } finally { finish(); }
  });

  it('同批撤销遇到同名文件时保持历史位置，移走占用文件后继续还原', async () => {
    const first = node('first', { filePath: 'project/a.png' }), second = node('second', { filePath: 'project/b.png' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [], historyIndex: 0,
      history: [{ nodes: [first, second], edges: [], groups: [] }], showToast: vi.fn() });
    fileMocks.restoreUndoTrashForHistory.mockResolvedValueOnce('restored').mockResolvedValueOnce('occupied');
    await expect(useAppStore.getState().undo()).resolves.toBe(false);
    expect(useAppStore.getState().nodes).toHaveLength(0);
    expect(useAppStore.getState().historyIndex).toBe(0);
    expect(useAppStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('b.png'), 'error');
    fileMocks.restoreUndoTrashForHistory.mockResolvedValueOnce('untracked').mockResolvedValueOnce('restored');
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    expect(useAppStore.getState().nodes.map(({ id }) => id)).toEqual(['first', 'second']);
  });

  it('does nothing for an empty selection and clears selected edges immediately before one undoable removal', async () => {
    useAppStore.setState({ nodes: [node('a'), node('b')], edges: [{ id: 'edge', source: 'a', target: 'b' }] });
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(false);
    expect(fileMocks.deleteNodeFiles).not.toHaveBeenCalled();
    expect(nodeExitMocks.playNodeExit).not.toHaveBeenCalled();
    expect(useAppStore.getState().history).toEqual([]);
    const finish = holdExit();
    useAppStore.setState({ edges: [{ id: 'edge', source: 'a', target: 'b', selected: true }] });
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    expect(useAppStore.getState().edges[0].selected).toBe(false);
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(false);
    await finish();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['a', 'b']);
    expect(useAppStore.getState().edges).toEqual([]);
    expect(useAppStore.getState().history).toHaveLength(1);
    expect(await useAppStore.getState().undo()).toBe(true);
    expect(useAppStore.getState().edges.map((edge) => edge.id)).toEqual(['edge']);
    expect(await useAppStore.getState().redo()).toBe(true);
    expect(useAppStore.getState().edges).toEqual([]);
  });

  it.each(['selection', 'batch'] as const)('keeps the 50-root API limit separate from complete manual selections (%s)', async (mode) => {
    const nodes = Array.from({ length: 60 }, (_, index) => node(`node-${index}`));
    useAppStore.setState({ nodes: [...nodes, node('survivor')], selectedNodeIds: nodes.map((item) => item.id) });
    const commit = useAppStore.getState().commitToHistory;
    const commitSpy = vi.fn(commit);
    useAppStore.setState({ commitToHistory: commitSpy });
    const finish = holdExit();
    if (mode === 'selection') {
      expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
      expect(useAppStore.getState().selectedNodeIds).toEqual([]);
    } else useAppStore.getState().deleteNodesBatch(nodes.map((item) => item.id));
    useAppStore.getState().setSelectedNodeIds(['survivor']);
    await finish();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(mode === 'selection'
      ? ['survivor'] : [...nodes.slice(50).map((item) => item.id), 'survivor']);
    expect(useAppStore.getState().selectedNodeIds).toEqual(['survivor']);
    expect(commitSpy).toHaveBeenCalledTimes(1);
  });

  it('deletes mixed edges and the last child of a mapped group while retaining manual empty groups', async () => {
    const folder = groupNode('folder-node');
    folder.data = { ...folder.data, groupId: 'folder-record' } as unknown as BaseNodeData;
    const child = { ...node('child'), parentId: folder.id };
    const empty = groupNode('manual-empty');
    useAppStore.setState({ nodes: [folder, child, empty, node('a'), node('b')], selectedNodeIds: [child.id],
      groups: [
        { id: 'folder-record', name: 'Folder', nodeIds: [child.id], color: '#fff', createdAt: 0 },
        { id: empty.id, name: 'Empty', nodeIds: [], color: '#fff', createdAt: 0 },
      ], edges: [{ id: 'independent', source: 'a', target: 'b', selected: true },
        { id: 'folder-edge', source: folder.id, target: 'a' }],
    });
    expect(useAppStore.getState().deleteSelectedCanvasElements()).toBe(true);
    await Promise.resolve();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual([empty.id, 'a', 'b']);
    expect(useAppStore.getState().groups.map((group) => group.id)).toEqual([empty.id]);
    expect(useAppStore.getState().edges).toEqual([]);
    expect(fileMocks.deleteNodeFiles).toHaveBeenCalledWith([child.data], expect.any(Set), expect.anything(), ['Folder'], expect.anything());
    expect(await useAppStore.getState().undo()).toBe(true);
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual([folder.id, child.id, empty.id, 'a', 'b']);
  });

  it('shares file-reference protection and keeps artifact-owned media out of file staging', async () => {
    const removed = node('removed', { filePath: 'project/shared.png' });
    const artifact = node('artifact', { artifactId: 'artifact-1', filePath: 'project/artifact.png' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [removed, artifact,
      node('director', { directorCaptureFilePaths: ['project/shared.png'] })], selectedNodeIds: [removed.id, artifact.id] });
    useAppStore.getState().deleteSelectedCanvasElements();
    expect(fileMocks.deleteNodeFiles).toHaveBeenCalledWith([removed.data], new Set(['project/shared.png', 'project/artifact.png']),
      'project-1', [], expect.objectContaining({ deletedNodeIds: [removed.id, artifact.id] }));
    await Promise.resolve();
  });

  it.each(['single', 'selection', 'group'] as const)('stages the completed import and restores it on immediate undo (%s)', async (mode) => {
    const group = groupNode('folder');
    const child = { ...node('incoming', { status: 'loading' }), parentId: group.id };
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [group, child], selectedNodeIds: [child.id] });
    useAppStore.getState().commitToHistory();
    let finish!: () => void;
    const copy = new Promise<void>((resolve) => { finish = resolve; }).then(() => {
      useAppStore.getState().updateNodeDataTransient(child.id, { filePath: 'project/import.png', status: 'success' });
    });
    void trackCanvasMediaImport('project-1', copy, child.id);
    if (mode === 'single') useAppStore.getState().deleteNode(child.id);
    else if (mode === 'selection') useAppStore.getState().deleteSelectedCanvasElements();
    else useAppStore.getState().deleteNodesBatch([group.id]);
    expect(fileMocks.deleteNodeFiles).not.toHaveBeenCalled();
    expect(useAppStore.getState().history).toHaveLength(1);
    const undo = useAppStore.getState().undo();
    finish();
    expect(await undo).toBe(true);
    expect(fileMocks.deleteNodeFiles.mock.calls[0][0]).toContainEqual(expect.objectContaining({ filePath: 'project/import.png' }));
    expect(useAppStore.getState().nodes.find((item) => item.id === child.id)?.data).toMatchObject({
      status: 'success', filePath: 'project/import.png',
    });
    expect(fileMocks.restoreUndoTrashForHistory).toHaveBeenCalledWith('project/import.png', 'project-1');
    expect(useAppStore.getState().history).toHaveLength(2);
  });

  it.each(['switch-back', 'reused-node'] as const)('cancels a delayed deletion when its target changes (%s)', async (boundary) => {
    const child = node('incoming', { status: 'loading' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [child] });
    let finish!: () => void;
    void trackCanvasMediaImport('project-1', new Promise<void>((resolve) => { finish = resolve; }), child.id);
    useAppStore.getState().deleteNode(child.id);
    if (boundary === 'switch-back') useAppStore.setState({ currentProjectId: 'other' });
    else useAppStore.setState({ nodes: [] });
    const replacement = node(child.id, { filePath: 'project/replacement.png' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [replacement] });
    finish();
    await nodeExitMocks.waitForPendingNodeExits();
    expect(fileMocks.deleteNodeFiles).not.toHaveBeenCalled();
    expect(useAppStore.getState().nodes).toEqual([replacement]);
  });

  it.each([false, true])('等待导入的删除命令在原画布版本上完成，版本变化则保留节点：%s', async (changeRevision) => {
    const child = node('incoming', { status: 'loading' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [child] });
    let finish!: () => void;
    void trackCanvasMediaImport('project-1', new Promise<void>((resolve) => { finish = resolve; }), child.id);
    const result = executeCommand({ id: 'delete', commandId: 'deleteNodes', projectId: 'project-1',
      baseRevision: useAppStore.getState().getCurrentRevision(), targetNodeIds: [child.id],
      params: {}, summary: '删除拖入的图片', risk: 'destructive', requiresConfirm: false });
    if (changeRevision) useAppStore.getState().incrementRevision();
    else useAppStore.getState().updateNodeDataTransient(child.id, { status: 'success', filePath: 'project/copied.png' });
    finish();
    expect((await result).status).toBe(changeRevision ? 'rejected' : 'success');
    expect(useAppStore.getState().nodes.some((item) => item.id === child.id)).toBe(changeRevision);
  });

  it('ignores unrelated imports and removes a failed placeholder without staging the external source', async () => {
    let fail!: () => void;
    const failedCopy = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('copy failed')); });
    const imported = node('incoming', { status: 'loading' });
    const ready = node('ready', { filePath: 'project/ready.png' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [imported, ready] });
    void trackCanvasMediaImport('project-1', failedCopy, imported.id);
    useAppStore.getState().deleteNode(ready.id);
    expect(fileMocks.deleteNodeFiles.mock.calls[0][0]).toEqual([ready.data]);
    await Promise.resolve();
    useAppStore.getState().deleteNode(imported.id);
    expect(fileMocks.deleteNodeFiles).toHaveBeenCalledTimes(1);
    fail();
    await nodeExitMocks.waitForPendingNodeExits();
    expect(useAppStore.getState().nodes).toEqual([]);
    expect(fileMocks.deleteNodeFiles.mock.calls[1][0].every((item) => item.filePath === undefined)).toBe(true);
  });

  it.each(['相邻视频尺寸回填', '其他节点移动', '重新加入同一节点', '切换项目'] as const)(
    '重做删除先落画布再启动附件暂存，等待期间不覆盖%s', async (change) => {
      const audio = { ...node('audio', { type: 'ai-audio', filePath: 'project/声音.wav' }), type: 'ai-audio' };
      const video = { ...node('video', { type: 'ai-video', nodeWidth: 280, nodeHeight: 160 }), type: 'ai-video' };
      const nodes = [audio, video];
      const history = [nodes, [video]].map((items) => ({ nodes: items, groups: [], edges: [] }));
      useAppStore.setState({ currentProjectId: 'project-1', nodes, history, historyIndex: -1 });
      let during: { ids: string[]; index: number } | undefined;
      let eligible: boolean | undefined;
      fileMocks.deleteNodeFiles.mockImplementationOnce(async (_files, _keep, _project, _folders, context) => {
        const state = useAppStore.getState();
        during = { ids: state.nodes.map((item) => item.id), index: state.historyIndex };
        await Promise.resolve();
        if (change === '相邻视频尺寸回填') {
          state.updateNodeDataTransient(video.id, { videoWidth: 320, videoHeight: 180, nodeWidth: 284, nodeHeight: 160 });
        } else if (change === '其他节点移动') {
          state.updateNodePositionTransient(video.id, { x: 56, y: 32 });
        } else if (change === '重新加入同一节点') {
          useAppStore.setState({ nodes });
        } else {
          useAppStore.setState({ currentProjectId: 'project-2', nodes: [node('different')], history: [], historyIndex: -1 });
        }
        eligible = context!.getLiveKeepPaths() !== null;
      });

      const completed = await useAppStore.getState().redo();
      expect(during).toEqual({ ids: ['video'], index: 0 });
      expect(completed).toBe(true);
      expect(fileMocks.deleteNodeFiles).toHaveBeenCalledOnce();
      const latest = useAppStore.getState();
      if (change === '切换项目') {
        expect(eligible).toBe(false);
        expect(latest.currentProjectId).toBe('project-2');
        expect(latest.nodes.map((item) => item.id)).toEqual(['different']);
        expect(latest.historyIndex).toBe(-1);
      } else if (change === '重新加入同一节点') {
        expect(eligible).toBe(false);
        expect(latest.nodes).toEqual(nodes);
      } else {
        expect(eligible).toBe(true);
        expect(latest.historyIndex).toBe(0);
        expect(latest.nodes).toHaveLength(1);
        if (change === '相邻视频尺寸回填') expect(latest.nodes[0].data.nodeWidth).toBe(284);
        else expect(latest.nodes[0].position).toEqual({ x: 56, y: 32 });
      }
    },
  );

  describe('视频初次适配不打断相邻节点的撤销重做', () => {
    const source = 'asset://project/素材.mp4';
    const metadata = { videoWidth: 320, videoHeight: 180, nodeWidth: 284, nodeHeight: 160 };
    function deletedAudio(extra: Partial<BaseNodeData> = {}) {
      const video = {
        ...node('video', {
          type: 'ai-video', role: 'source', videoUrl: source,
          filePath: 'project/素材.mp4', nodeWidth: 280, nodeHeight: 160, ...extra,
        }),
        type: 'ai-video',
      };
      const audio = { ...node('audio', { type: 'ai-audio', filePath: 'project/声音.wav' }), type: 'ai-audio' };
      const history = [{ nodes: [video, audio], groups: [], edges: [] }];
      useAppStore.setState({ currentProjectId: 'project-1', nodes: [video], history, historyIndex: 0 });
      return useAppStore.getState();
    }

    it.each(['撤销前', '还原附件期间', '撤销后', '重做后'] as const)('%s收到首帧尺寸，撤销重做删除音频时保留视频尺寸', async (timing) => {
      const state = deletedAudio();
      const fit = () => state.updateNodeDataTransient('video', metadata);
      if (timing === '撤销前') fit();
      if (timing === '还原附件期间') fileMocks.restoreUndoTrashForHistory.mockImplementationOnce(async () => {
        fit();
        return 'restored';
      });
      expect(await state.undo()).toBe(true);
      if (timing === '撤销后') fit();
      expect(await state.redo()).toBe(true);
      if (timing === '重做后') fit();
      expect(useAppStore.getState().nodes).toMatchObject([{ id: 'video', data: metadata }]);
      expect(await state.undo()).toBe(true);
      expect(useAppStore.getState().nodes).toMatchObject([{ id: 'video', data: metadata }, { id: 'audio' }]);
    });

    it('竖屏按现有短边适配，允许从已撤销的删除重做', async () => {
      const state = deletedAudio({ nodeWidth: 225 });
      expect(await state.undo()).toBe(true);
      const portrait = { videoWidth: 180, videoHeight: 320, nodeWidth: 225, nodeHeight: 400 };
      state.updateNodeDataTransient('video', portrait);
      expect(await state.redo()).toBe(true);
      expect(useAppStore.getState().nodes).toMatchObject([{ id: 'video', data: portrait }]);
    });

    it('撤销相邻节点的位置变化时保留刚适配的视频尺寸', async () => {
      const state = deletedAudio();
      expect(await state.undo()).toBe(true);
      state.updateNodePositionTransient('audio', { x: 16, y: 22 });
      state.updateNodeDataTransient('video', metadata);
      expect(await state.undo()).toBe(true);
      expect(useAppStore.getState().nodes).toMatchObject([
        { id: 'video', data: metadata }, { id: 'audio', position: { x: 0, y: 0 } },
      ]);
      expect(await state.redo()).toBe(true);
      expect(useAppStore.getState().nodes).toMatchObject([
        { id: 'video', data: metadata }, { id: 'audio', position: { x: 16, y: 22 } },
      ]);
    });

    it.each(['手动缩放', '更换视频', '更换文件', '更换产物', '已知尺寸', '改名', '移动节点'] as const)('真实变化仍使旧重做失效：%s', async (change) => {
      const state = deletedAudio(change === '已知尺寸' ? { videoWidth: 320, videoHeight: 180 } : {});
      expect(await state.undo()).toBe(true);
      state.updateNodeDataTransient('video', {
        ...metadata,
        ...(change === '手动缩放' && { nodeWidth: 320, nodeHeight: 180 }),
        ...(change === '更换视频' && { videoUrl: 'asset://project/另一段.mp4' }),
        ...(change === '更换文件' && { filePath: 'project/另一段.mp4' }),
        ...(change === '更换产物' && { artifactId: 'replacement' }),
        ...(change === '改名' && { displayLabel: '新的标题' }),
      });
      if (change === '移动节点') state.updateNodePositionTransient('video', { x: 50, y: 30 });
      expect(await state.redo()).toBe(false);
      expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['video', 'audio']);
      expect(fileMocks.deleteNodeFiles).not.toHaveBeenCalled();
    });
  });

  it.each(['undo', 'redo'] as const)('keeps queued %s out of a switched and reopened canvas', async (action) => {
    const child = node('incoming', { status: 'loading' });
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [child] });
    let finish!: () => void;
    void trackCanvasMediaImport('project-1', new Promise<void>((resolve) => { finish = resolve; }), child.id);
    useAppStore.getState().deleteNode(child.id);
    const transition = useAppStore.getState()[action]();
    await Promise.resolve();
    useAppStore.setState({ currentProjectId: 'other' });
    const replacement = node('replacement');
    const replacementHistory = [[], [replacement], []].map((nodes) => ({ nodes, groups: [], edges: [] }));
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [replacement], history: replacementHistory, historyIndex: 0 });
    try {
      expect(await transition).toBe(false);
      expect(useAppStore.getState().history).toBe(replacementHistory);
      expect(useAppStore.getState().nodes).toEqual([replacement]);
    } finally { finish(); }
  });

  it.each(['switch-back', 'import', 'exchange-epoch', 'native-runtime'] as const)('rejects a stale exit after same-ID canvas replacement (%s)', async (boundary) => {
    const original = node('same-id', { label: 'old' });
    const replacement = node('same-id', { label: 'replacement' });
    const context = { kind: 'canvas' as const, schemaVersion: 2 as const, modelGeneration: 1, runtimeEpoch: 'old-runtime',
      projectId: 'owner', projectEpoch: 1, canvasId: 'project-1', canvasEpoch: 1, canvasRevision: 1, episodeId: null };
    useAppStore.setState({ currentProjectId: 'project-1', nodes: [original],
      projects: [{ id: 'project-1', name: 'Project', createdAt: 1, updatedAt: 1, exchangeEpoch: 1 }],
      ...(boundary === 'native-runtime' ? { projectExecutionContext: context } : {}) });
    const finish = holdExit();
    useAppStore.getState().deleteNode(original.id);
    const fileContext = fileMocks.deleteNodeFiles.mock.calls[0][4]!;
    if (boundary === 'switch-back') {
      useAppStore.setState({ currentProjectId: 'other' });
      useAppStore.setState({ currentProjectId: 'project-1', nodes: [replacement] });
    } else if (boundary === 'import') useAppStore.setState({ nodes: [replacement], history: [], historyIndex: -1 });
    else if (boundary === 'exchange-epoch') useAppStore.setState({ nodes: [replacement], projects: [
      { id: 'project-1', name: 'Project', createdAt: 1, updatedAt: 1, exchangeEpoch: 2 },
    ] });
    else useAppStore.setState({ nodes: [replacement], projectExecutionContext: { ...context, runtimeEpoch: 'new-runtime' } });
    expect(fileContext.getLiveKeepPaths()).toBeNull();
    await finish();
    expect(useAppStore.getState().nodes).toEqual([replacement]);
  });

  it('does not delete a replacement that reuses an ID after the original leaves the canvas', async () => {
    useAppStore.setState({ nodes: [node('same-id')] });
    const finish = holdExit();
    useAppStore.getState().deleteNode('same-id');
    useAppStore.setState({ nodes: [] });
    const replacement = node('same-id', { label: 'new incarnation' });
    useAppStore.setState({ nodes: [replacement] });
    await finish();
    expect(useAppStore.getState().nodes).toEqual([replacement]);
  });

  it.each(['undo', 'redo'] as const)('keeps already-restored same-ID nodes when an old exit finishes after %s', async (transition) => {
    useAppStore.setState({ nodes: [node('same-id')] });
    useAppStore.getState().commitToHistory();
    useAppStore.getState().updateNodePositionTransient('same-id', { x: 100, y: 20 });
    const finish = holdExit();
    useAppStore.getState().deleteNode('same-id');
    expect(await useAppStore.getState().undo()).toBe(true);
    if (transition === 'redo') expect(await useAppStore.getState().redo()).toBe(true);
    const restored = useAppStore.getState().nodes;
    await finish();
    expect(useAppStore.getState().nodes).toEqual(restored);
    expect(useAppStore.getState().nodes[0].position).toEqual(transition === 'undo' ? { x: 0, y: 0 } : { x: 100, y: 20 });
  });

  it('allows progress, geometry, revision changes and history prefix trimming while preserving a new selection', async () => {
    useAppStore.setState({ nodes: [node('removed'), node('survivor')], selectedNodeIds: ['removed'] });
    const finish = holdExit();
    useAppStore.getState().deleteSelectedCanvasElements();
    useAppStore.getState().updateNodeDataTransient('removed', { status: 'loading', mediaTaskStage: 'querying' });
    for (let index = 1; index <= 60; index += 1) {
      useAppStore.getState().updateNodePositionTransient('survivor', { x: index, y: 0 });
      useAppStore.getState().commitToHistory();
      useAppStore.getState().incrementRevision();
    }
    useAppStore.getState().setSelectedNodeIds(['survivor']);
    await finish();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['survivor']);
    expect(useAppStore.getState().nodes[0].position).toEqual({ x: 60, y: 0 });
    expect(useAppStore.getState().selectedNodeIds).toEqual(['survivor']);
  });

  it('invalidates file staging after synchronous exit setup failure and still supports a later deletion', async () => {
    useAppStore.setState({ nodes: [node('removed')] });
    nodeExitMocks.playNodeExit.mockImplementationOnce(() => { throw new Error('exit setup failed'); });
    expect(() => useAppStore.getState().deleteNode('removed')).toThrow('exit setup failed');
    expect(fileMocks.deleteNodeFiles.mock.calls[0][4]!.getLiveKeepPaths()).toBeNull();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['removed']);
    useAppStore.getState().deleteNode('removed');
    await Promise.resolve();
    expect(useAppStore.getState().nodes).toEqual([]);
  });

  it('completes deletion if the exit promise rejects', async () => {
    useAppStore.setState({ nodes: [node('removed')] });
    nodeExitMocks.playNodeExit.mockRejectedValueOnce(new Error('exit failed'));
    useAppStore.getState().deleteNode('removed');
    await Promise.resolve();
    expect(useAppStore.getState().nodes).toEqual([]);
  });

  it('finishes independent overlapping deletions without cancelling either operation', async () => {
    useAppStore.setState({ nodes: [node('a'), node('b'), node('c')] });
    const finishFirst = holdExit();
    useAppStore.getState().deleteNode('a');
    const finishSecond = holdExit();
    useAppStore.getState().deleteNodesBatch(['a', 'b']);
    await finishFirst();
    await finishSecond();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['c']);
  });
}
