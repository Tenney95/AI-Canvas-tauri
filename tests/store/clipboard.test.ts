/**
 * clipboard — 回归测试：canvas clipboard。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import { createCanvasNoteData, type BaseNodeData, type NodeType } from '../../src/types';
import { DEFAULT_COMFY_H3_MEMORY_SETTINGS } from '../../src/types/comfyLaunch';

const fileMocks = vi.hoisted(() => ({
  copyFileToProjectData: vi.fn(),
  saveDataUrlToProjectData: vi.fn(),
  saveBinaryToProjectData: vi.fn(),
  readBinaryFile: vi.fn(),
  readFileToDataUrl: vi.fn(async () => null),
  fileUriToPath: vi.fn((uri: string) => uri.slice(7)),
  buildNodeFileName: vi.fn(() => 'clipboard.mp4'),
  moveToUndoTrash: vi.fn(async () => undefined),
}));

vi.mock('../../src/services/fileService', () => ({
  ...fileMocks,
  setBaseDataDir: vi.fn(),
  syncAuthorizedDirectories: vi.fn(async () => undefined),
  waitForPendingNodeFileDeletions: vi.fn(async () => undefined),
  resolveGroupUndoTrashPaths: vi.fn(async () => []),
  resolveNodeUndoTrashPaths: vi.fn(async () => []),
  collectNodeFileReferences: vi.fn(() => new Set<string>()),
  deleteNodeFiles: vi.fn(async () => undefined),
  deletedGroupFolderNames: vi.fn(() => []),
}));

vi.mock('../../src/services/pollManager', () => ({
  cancelNodePolling: vi.fn(),
  clearProjectTasks: vi.fn(),
  resumePendingTasks: vi.fn(async () => undefined),
}));

import { useAppStore } from '../../src/store/useAppStore';
import { createNodeDuplicateDrag } from '../../src/store/store.nodes';
import * as core from '../../src/services/fs/core';
import { canReuseProjectFile, type ProjectFileStaging } from '../../src/services/fs/projectFileStaging';

function node(id: string): Node<BaseNodeData> {
  return {
    id,
    type: 'ai-text',
    position: { x: 0, y: 0 },
    data: { label: id, type: 'ai-text', status: 'success' },
  };
}

function mediaNode(id: string, projectId: string): Node<BaseNodeData> {
  return {
    id,
    type: 'ai-image',
    position: { x: 0, y: 0 },
    data: {
      label: id,
      type: 'ai-image',
      status: 'success',
      filePath: `/data/${projectId}/original.png`,
      relativePath: 'original.png',
      assetId: 'asset-from-source-project',
      imageUrl: `asset:///data/${projectId}/original.png`,
      thumbnailUrl: `asset:///data/${projectId}/original.png`,
    },
  };
}

function directorNode(
  id: string,
  runtime: 'lightweight-web' | 'blender',
  status: 'loading' | 'error',
): Node<BaseNodeData> {
  return {
    id,
    type: 'ai-director',
    position: { x: 0, y: 0 },
    data: {
      label: id,
      type: 'ai-director',
      role: 'source',
      status,
      error: '源节点的瞬时错误',
      directorRuntimeKind: runtime,
      directorInstanceId: id,
      directorStatus: 'ready',
      directorCaptureUrls: ['asset:///director/frame-a.png'],
      directorCaptureFilePaths: ['/data/project-a/frame-a.png'],
      imageUrl: 'asset:///director/frame-a.png',
      thumbnailUrl: 'asset:///director/frame-a.png',
      videoUrl: 'asset:///director/reference.mp4',
      filePath: '/data/project-a/reference.mp4',
    },
  };
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ projectLoadStatus: 'ready', projects: ['a', 'b', 'project-a', 'project-b']
    .map((id) => ({ id, name: id, createdAt: 1, updatedAt: 1 })) });
  fileMocks.saveDataUrlToProjectData.mockReset();
  fileMocks.copyFileToProjectData.mockReset();
  fileMocks.copyFileToProjectData.mockImplementation(async (_source: string, projectId: string) => ({
    filePath: `/data/${projectId}/copied.png`,
    assetUrl: `asset:///data/${projectId}/copied.png`,
    fileName: 'copied.png',
  }));
});

describe('canvas clipboard', () => {
  it.each(['loaded', 'error'])('AC-5 / AC-6 粘贴图片只测量一次，仅保留有效像素尺寸 %s', async (mode) => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    const width = Number(process.env.RESOLUTION_NONCE ?? 2048);
    const load = vi.fn();
    vi.stubGlobal('Image', class {
      naturalWidth = width;
      naturalHeight = width;
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) {
        load(url);
        if (mode === 'error') this.onerror?.();
        else this.onload?.();
      }
    });
    vi.stubGlobal('navigator', { clipboard: { read: async () => [{
      types: ['text/uri-list'], getType: async () => new Blob(['file:///external/photo.png']),
    }] } });
    try {
      useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
      await useAppStore.getState().pasteExternalContent({ x: 0, y: 0 });
      const data = useAppStore.getState().nodes[0].data;
      expect(load).toHaveBeenCalledExactlyOnceWith(data.imageUrl);
      if (mode === 'loaded') {
        expect(data).toMatchObject({ imageWidth: width, imageHeight: width, nodeWidth: 280, nodeHeight: 280 });
        if (process.env.RESOLUTION_NONCE) console.info('AC-5', data.imageWidth, data.imageHeight);
      } else {
        expect(data).toMatchObject({ nodeWidth: 280, nodeHeight: 158 });
        expect(data).not.toHaveProperty('imageWidth');
        expect(data).not.toHaveProperty('imageHeight');
      }
    } finally { owner.mockRestore(); vi.unstubAllGlobals(); }
  });

  it.each(['ai-image', 'ai-video', 'ai-audio', 'ai-text', 'ai-markdown'] as const)(
    '原生作品跨画布粘贴 %s 复用原件与归属，不跨画布接回未复制的旧边', async (type) => {
      const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
      const name = (process.env.IMP_NONCE || 'original') + '-' + type;
      const storageRootRef = 'r2-22222222-2222-4222-8222-222222222222';
      const path = '/project/roots/' + storageRootRef + '/' + name;
      const source = node('source');
      source.type = type;
      source.data = { label: name, type, filePath: path, fileName: name, assetId: 'existing', relativePath: name, storageRootRef };
      fileMocks.copyFileToProjectData.mockResolvedValue({ filePath: path, assetUrl: 'asset://' + path, fileName: name, reused: true });
      try {
        useAppStore.setState({ currentProjectId: 'a', nodes: [source], selectedNodeIds: ['source'], edges: [] });
        useAppStore.getState().copySelectedNodes();
        useAppStore.setState({ currentProjectId: 'b', nodes: [], selectedNodeIds: [] });
        await useAppStore.getState().pasteNodes({ x: 30, y: 30 });
        expect(fileMocks.copyFileToProjectData).toHaveBeenCalledWith(path, 'b',
          expect.objectContaining({ reuseExistingProjectFile: true, deduplicateByContent: true }));
        const [pasted] = useAppStore.getState().nodes;
        expect(pasted.data).toMatchObject({ filePath: path, assetId: 'existing', relativePath: name, storageRootRef });
        expect(useAppStore.getState().edges).toHaveLength(0);
        if (process.env.IMP_NONCE) process.stdout.write(`pasted ${pasted.data.fileName}\n`);
        if (type === 'ai-markdown') {
          const id = await useAppStore.getState().duplicateNode(pasted.id);
          expect(useAppStore.getState().nodes.find((n) => n.id === id)?.data).toMatchObject({
            filePath: path, assetId: 'existing', relativePath: name,
          });
        }
      } finally { owner.mockRestore(); }
    },
  );

  it('原生外部剪贴板复用的文件在切换画布后也不会被回收', async () => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    vi.stubGlobal('FileReader', class {
      result = 'data:video/mp4;base64,YQ==';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    vi.stubGlobal('navigator', { clipboard: { read: async () => [{
      types: ['video/mp4'], getType: async () => new Blob(['a'], { type: 'video/mp4' }),
    }] } });
    try {
      useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
      fileMocks.moveToUndoTrash.mockClear();
      fileMocks.saveDataUrlToProjectData.mockImplementation(async () => {
        useAppStore.setState({ currentProjectId: 'b', nodes: [] });
        return { assetUrl: 'asset:///data/a/clip.mp4', filePath: '/data/a/clip.mp4', reused: true };
      });
      await useAppStore.getState().pasteExternalContent({ x: 20, y: 30 });
      expect(fileMocks.saveDataUrlToProjectData).toHaveBeenCalledWith(expect.any(String), 'a', 'clipboard.mp4',
        expect.objectContaining({ deduplicateByContent: true, reuseExistingProjectFile: true, staging: expect.anything() }));
      expect(fileMocks.moveToUndoTrash).not.toHaveBeenCalled();
      expect(useAppStore.getState().nodes).toHaveLength(0);
    } finally { owner.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('同批多文件共享一次暂存，节点发布后才释放本次新建的文件', async () => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    const path = '/data/target/new.png';
    const stages: ProjectFileStaging[] = [];
    fileMocks.copyFileToProjectData.mockImplementation(async (_source, _id, options) => {
      if (options.staging) {
        stages.push(options.staging);
        if (stages.length === 1) await options.staging.write(path, async () => undefined);
        expect(canReuseProjectFile(path)).toBe(false);
        expect(canReuseProjectFile(path, options.staging)).toBe(true);
      }
      return { filePath: path, assetUrl: 'asset://' + path, fileName: 'new.png', reused: stages.length > 1 };
    });
    try {
      useAppStore.setState({ currentProjectId: 'a', nodes: [mediaNode('one', 'a'), mediaNode('two', 'a')], selectedNodeIds: ['one', 'two'] });
      useAppStore.getState().copySelectedNodes();
      useAppStore.setState({ currentProjectId: 'b', nodes: [] });
      await useAppStore.getState().pasteNodes({ x: 0, y: 0 });
      expect(stages).toHaveLength(2);
      expect(stages[0]).toBe(stages[1]);
      expect(canReuseProjectFile(path)).toBe(true);
      expect(useAppStore.getState().nodes.map((n) => n.data.filePath)).toEqual([path, path]);
    } finally { owner.mockRestore(); }
  });

  it.each(['txt', 'md'])('原生剪贴板 %s 文件按原始字节查重并复用，保留 BOM 和换行', async (ext) => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    const output = (process.env.IMP_NONCE ?? '正文') + '\r\n第二行';
    const bytes = new TextEncoder().encode('\uFEFF' + output);
    const file = new File([bytes], '原文.' + ext);
    const filePath = '/data/a/已有.' + ext;
    try {
      useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
      fileMocks.saveBinaryToProjectData.mockResolvedValueOnce({ filePath, reused: true });
      fileMocks.readBinaryFile.mockResolvedValueOnce(bytes);
      await useAppStore.getState().pasteExternalFromDataTransfer({ files: [file], items: [], types: [] }, { x: 0, y: 0 });
      expect(useAppStore.getState().nodes.map((n) => n.data)).toEqual([expect.objectContaining({
        output, type: ext === 'md' ? 'ai-markdown' : 'ai-text', fileName: '已有.' + ext, filePath,
      })]);
      expect(fileMocks.saveBinaryToProjectData).toHaveBeenCalledWith(bytes, 'a', file.name,
        expect.objectContaining({ deduplicateByContent: true, staging: expect.anything() }));
    } finally { owner.mockRestore(); }
  });

  it('原生粘贴文件 URI 直接复用受管子根内的文档和图片', async () => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    const root = '/data/a/roots/r2-22222222-2222-4222-8222-222222222222/';
    const files = [root + '原文.md', root + '原图.png'];
    vi.stubGlobal('Image', class {
      onerror?: () => void;
      set src(_src: string) { this.onerror?.(); }
    });
    vi.stubGlobal('navigator', { clipboard: { read: async () => [{
      types: ['text/uri-list'], getType: async () => new Blob([files.map((file) => 'file://' + file).join('\r\n')]),
    }] } });
    try {
      useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
      fileMocks.copyFileToProjectData.mockImplementation(async (filePath) => ({
        filePath, assetUrl: 'asset://' + filePath, fileName: filePath.split('/').at(-1), reused: true,
      }));
      fileMocks.readBinaryFile.mockResolvedValue(new TextEncoder().encode('正文'));
      await useAppStore.getState().pasteExternalContent({ x: 0, y: 0 });
      expect(useAppStore.getState().nodes.map((n) => n.data.filePath)).toEqual(files);
      expect(fileMocks.saveDataUrlToProjectData).not.toHaveBeenCalled();
    } finally { owner.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('原生粘贴多个宿主路径时逐个传输，不把所有音视频绑定到第一项', async () => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    const files = [{ name: 'first.mp3', path: '/data/a/first.mp3' }, { name: 'last.mp4', path: '/data/a/last.mp4' }];
    try {
      useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
      fileMocks.copyFileToProjectData.mockImplementation(async (filePath) => ({
        filePath, assetUrl: 'asset://' + filePath, fileName: filePath.split('/').at(-1), reused: true,
      }));
      const dt = { files, items: files.map(() => ({ kind: 'file' })), types: [],
        getAsFileSystemHandle: async () => ({}) };
      await useAppStore.getState().pasteExternalFromDataTransfer(dt, { x: 0, y: 0 });
      await vi.waitFor(() => expect(useAppStore.getState().nodes.map((n) => n.data.filePath))
        .toEqual(files.map((file) => file.path)));
      expect(fileMocks.copyFileToProjectData.mock.calls.map(([, , options]) => options.reuseExistingProjectFile))
        .toEqual([true, true]);
    } finally { owner.mockRestore(); }
  });

  it('取消本次粘贴只允许回收独占新文件，绝不回收目标作品内已复用的另一文件', async () => {
    const owner = vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    const guard = vi.spyOn(await import('../../src/services/fs/nativeNodeTrash'), 'createNativeNodeTrashGuard')
      .mockResolvedValue({ references: new Set(), chatImagePaths: new Map(), isCurrent: async () => true });
    const path = '/data/a/just-created.png';
    fileMocks.moveToUndoTrash.mockClear();
    fileMocks.copyFileToProjectData.mockImplementationOnce(async (_source, _id, options) => {
      await options.staging?.write(path, async () => undefined);
      return { filePath: path, assetUrl: 'asset://' + path, fileName: 'just-created.png' };
    }).mockImplementationOnce(async () => {
      useAppStore.setState({ currentProjectId: 'b', nodes: [] });
      return { filePath: '/data/a/existing.png', assetUrl: 'asset:///data/a/existing.png', fileName: 'existing.png', reused: true };
    });
    try {
      useAppStore.setState({ currentProjectId: 'a', nodes: [mediaNode('one', 'a'), mediaNode('two', 'a')], selectedNodeIds: ['one', 'two'] });
      useAppStore.getState().copySelectedNodes();
      await useAppStore.getState().pasteNodes({ x: 0, y: 0 });
      expect(fileMocks.moveToUndoTrash).toHaveBeenCalledExactlyOnceWith(path, 'a', expect.any(Function));
      expect(canReuseProjectFile(path)).toBe(true);
      expect(useAppStore.getState().nodes).toHaveLength(0);
    } finally { owner.mockRestore(); guard.mockRestore(); }
  });
  it('系统剪贴板写盘期间切集，不把原分集路径或历史写入新分集', async () => {
    const keep = node('episode-b-node');
    useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
    let beginWrite!: () => void;
    let finishWrite!: (result: { assetUrl: string; filePath: string }) => void;
    const writing = new Promise<void>((resolve) => { beginWrite = resolve; });
    fileMocks.saveDataUrlToProjectData.mockImplementation(() => {
      beginWrite();
      return new Promise((resolve) => { finishWrite = resolve; });
    });
    vi.stubGlobal('FileReader', class {
      result = 'data:video/mp4;base64,bG9jYWw=';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    vi.stubGlobal('navigator', { clipboard: { read: async () => [{
      types: ['video/mp4'], getType: async () => new Blob(['local video'], { type: 'video/mp4' }),
    }] } });
    try {
      const pending = useAppStore.getState().pasteExternalContent({ x: 20, y: 30 });
      await writing;
      useAppStore.setState({ currentProjectId: 'b', nodes: [keep], history: [], historyIndex: -1 });
      finishWrite({ assetUrl: 'asset:///data/a/clipboard.mp4', filePath: '/data/a/clipboard.mp4' });
      await pending;
      expect(useAppStore.getState().nodes).toEqual([keep]);
      expect(useAppStore.getState().history).toEqual([]);
      expect(fileMocks.saveDataUrlToProjectData).toHaveBeenCalledTimes(1);
      expect(fileMocks.saveDataUrlToProjectData).toHaveBeenCalledWith(expect.any(String), 'a', 'clipboard.mp4',
        expect.objectContaining({ deduplicateByContent: false, assertCurrent: expect.any(Function) }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('系统剪贴板在原画布仍可批量插入源节点', async () => {
    useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
    vi.stubGlobal('navigator', { clipboard: { read: async () => [{
      types: ['text/plain'], getType: async () => ({ text: async () => '原画布正文' }),
    }] } });
    try {
      await useAppStore.getState().pasteExternalContent({ x: 20, y: 30 });
      const [pasted] = useAppStore.getState().nodes;
      expect(pasted?.data.output).toBe('原画布正文');
      expect(pasted?.data.role).toBe('source');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('外部粘贴解析期间切到剧本页，不向隐藏画布提交；切回后可正常粘贴', async () => {
    useAppStore.setState({ currentProjectId: 'a', projectWorkspaceView: 'canvas', nodes: [] });
    const transfer = { files: [], items: [], types: ['text/plain'], getData: () => '待粘贴的正文' };
    const pending = useAppStore.getState().pasteExternalFromDataTransfer(transfer, { x: 20, y: 30 });
    useAppStore.getState().setProjectWorkspaceView('script');
    await pending;
    expect(useAppStore.getState().nodes).toHaveLength(0);

    useAppStore.getState().setProjectWorkspaceView('canvas');
    await useAppStore.getState().pasteExternalFromDataTransfer(transfer, { x: 20, y: 30 });
    expect(useAppStore.getState().nodes).toHaveLength(1);
    expect(useAppStore.getState().nodes[0].data.output).toBe('待粘贴的正文');
  });

  it('copies nested descendants once for overlapping group selections', () => {
    const root = { ...node('root'), type: 'group' };
    const child = { ...node('child'), type: 'group', parentId: root.id };
    const leaf = { ...node('leaf'), parentId: child.id };
    useAppStore.setState({ nodes: [root, child, leaf, node('outside')], selectedNodeIds: [root.id, child.id] });
    expect(useAppStore.getState().copySelectedNodes()).toBe(true);
    expect(useAppStore.getState().clipboard.nodes.map((item) => item.id)).toEqual(['root', 'child', 'leaf']);
    expect(useAppStore.getState().clipboard.nodes[2].parentId).toBe(child.id);
    expect(useAppStore.getState().nodes).toHaveLength(4);
  });

  it('keeps incoming connections without copying outgoing external connections', () => {
    const incomingEdge: Edge = {
      id: 'edge-source-copy',
      source: 'source',
      target: 'copy',
      sourceHandle: 'output',
      targetHandle: 'prompt',
      type: 'smoothstep',
      animated: true,
      data: { channel: 'reference' },
    };
    const outgoingEdge: Edge = {
      id: 'edge-copy-downstream',
      source: 'copy',
      target: 'downstream',
    };
    useAppStore.setState({
      nodes: [node('source'), node('copy'), node('downstream')],
      edges: [incomingEdge, outgoingEdge],
      selectedNodeIds: ['copy'],
      showToast: vi.fn(),
    });

    useAppStore.getState().copySelectedNodes();
    useAppStore.getState().pasteNodes({ x: 30, y: 30 });

    const pastedNode = useAppStore.getState().nodes.find((item) => (
      !['source', 'copy', 'downstream'].includes(item.id)
    ));
    expect(pastedNode).toBeDefined();

    const pastedIncomingEdge = useAppStore.getState().edges.find((edge) => (
      edge.source === 'source' && edge.target === pastedNode?.id
    ));
    expect(pastedIncomingEdge).toMatchObject({
      sourceHandle: 'output',
      targetHandle: 'prompt',
      type: 'smoothstep',
      animated: true,
      data: { channel: 'reference' },
    });
    expect(useAppStore.getState().edges).not.toContainEqual(expect.objectContaining({
      source: pastedNode?.id,
      target: 'downstream',
    }));
  });

  it('remaps both ends of connections between copied nodes', () => {
    useAppStore.setState({
      nodes: [node('first'), node('second')],
      edges: [{ id: 'edge-first-second', source: 'first', target: 'second' }],
      selectedNodeIds: ['first', 'second'],
      showToast: vi.fn(),
    });

    useAppStore.getState().copySelectedNodes();
    useAppStore.getState().pasteNodes({ x: 30, y: 30 });

    const pastedIds = useAppStore.getState().nodes
      .filter((item) => !['first', 'second'].includes(item.id))
      .map((item) => item.id);
    const pastedEdges = useAppStore.getState().edges.filter((edge) => (
      pastedIds.includes(edge.source) && pastedIds.includes(edge.target)
    ));
    expect(pastedEdges).toHaveLength(1);
  });

  it.each(['a', 'b'])('旧剪贴板仅在同一项目中从现有上游恢复入边（目标：%s）', async (targetProject) => {
    const target = node('target');
    const incoming = { id: 'incoming', source: 'upstream', target: target.id };
    useAppStore.setState({
      currentProjectId: targetProject, nodes: [node('upstream'), target], edges: [incoming],
      clipboard: { nodes: [target], groups: [], projectId: 'a' },
    });
    await useAppStore.getState().pasteNodes({ x: 0, y: 0 });
    const { nodes, edges } = useAppStore.getState();
    const pasted = nodes.find((item) => item.id !== 'upstream' && item.id !== target.id)!;
    expect(edges.slice(1)).toEqual(targetProject === 'a' ? [expect.objectContaining({ source: 'upstream', target: pasted.id })] : []);
  });

  it('copies director outputs but creates an independent runtime instance', () => {
    const source = directorNode('director-source', 'blender', 'error');
    useAppStore.setState({
      currentProjectId: 'project-a',
      nodes: [source],
      edges: [],
      selectedNodeIds: [source.id],
      showToast: vi.fn(),
    });

    useAppStore.getState().copySelectedNodes();
    useAppStore.getState().pasteNodes({ x: 30, y: 30 });

    const pasted = useAppStore.getState().nodes.find((item) => item.id !== source.id);
    expect(pasted).toBeDefined();
    expect(pasted?.data).toMatchObject({
      directorRuntimeKind: 'blender',
      directorInstanceId: pasted?.id,
      directorStatus: 'idle',
      status: 'success',
      directorCaptureUrls: ['asset:///director/frame-a.png'],
      directorCaptureFilePaths: ['/data/project-a/frame-a.png'],
      imageUrl: 'asset:///director/frame-a.png',
      videoUrl: 'asset:///director/reference.mp4',
      filePath: '/data/project-a/reference.mp4',
    });
    expect(pasted?.data.error).toBeUndefined();
    expect(pasted?.data.directorCaptureUrls).not.toBe(source.data.directorCaptureUrls);
    expect(useAppStore.getState().directorDeskRuntimeRequest).toBeNull();
  });
});

describe('创建副本', () => {
  const generationStates: { name: string; task: Partial<BaseNodeData> }[] = [
    { name: '正在生成', task: { status: 'loading', mediaTaskStage: 'querying', generationStartedAt: 100 } },
    { name: '已生成', task: { status: 'success' } },
    { name: '生成失败', task: { status: 'error' } },
    { name: '查询已暂停', task: { status: 'idle', mediaTaskState: 'paused', videoTaskState: 'paused', generationStartedAt: 100 } },
  ];

  it.each(generationStates)('原视频$name时，副本保留生成配置并清空结果及任务状态', async ({ task }) => {
    const configuration = {
      prompt: '让 @{reference:首帧} 中的镜头缓慢推进',
      provider: 'comfyui',
      model: 'video-model',
      workflowId: 'video-workflow',
      workflowInputs: { '1/prompt': '镜头缓慢推进' },
      seedanceDuration: 5,
      comfyH3MemoryPreset: 'safe12',
    } satisfies Partial<BaseNodeData>;
    const source: Node<BaseNodeData> = {
      ...node('generator'),
      type: 'ai-video',
      data: {
        ...node('generator').data, type: 'ai-video',
        ...configuration, ...task,
        videoUrl: 'asset:///data/a/previous.mp4',
        output: 'https://example.test/previous.mp4',
        filePath: '/data/a/previous.mp4',
        relativePath: 'previous.mp4',
        storageRootRef: 'old-result-root',
        outputHistory: [{ id: 'previous-result' }],
        comfyH3MemoryApplied: {
          workflowId: configuration.workflowId, preset: 'safe12',
          settings: { ...DEFAULT_COMFY_H3_MEMORY_SETTINGS, preset: 'safe12' }, applied: ['attention'],
        },
        runninghubStage: '旧任务进度',
        workflowApiStage: '旧工作流进度',
        error: '旧任务提示',
      },
    };
    const before = structuredClone(source);
    useAppStore.setState({ currentProjectId: 'a', nodes: [source], selectedNodeIds: [source.id], showToast: vi.fn() });

    await useAppStore.getState().duplicateSelectedNodes();

    const { nodes } = useAppStore.getState();
    expect(nodes).toHaveLength(2);
    expect(nodes.find((item) => item.id === source.id)).toEqual(before);
    const duplicate = nodes.find((item) => item.id !== source.id);
    expect(duplicate?.data).toMatchObject({ ...configuration, status: 'idle' });
    expect(duplicate?.data.workflowInputs).not.toBe(source.data.workflowInputs);
    for (const field of ['output', 'videoUrl', 'filePath', 'relativePath', 'storageRootRef', 'outputHistory', 'generationStartedAt',
      'mediaTaskState', 'mediaTaskStage', 'videoTaskState', 'comfyH3MemoryApplied', 'runninghubStage', 'workflowApiStage', 'error']) {
      expect(duplicate?.data[field], field).toBeUndefined();
    }
    expect(fileMocks.copyFileToProjectData).not.toHaveBeenCalled();
  });

  it('图片副本保留下一次扩图使用的垫图，清空上一轮结果', async () => {
    const source = mediaNode('generator', 'a');
    const outpaintInput = { url: 'asset:///data/a/padding.png', assetId: 'padding',
      relativePath: 'padding.png', width: 1440, height: 2560 };
    source.data.outpaintInput = outpaintInput;
    useAppStore.setState({ currentProjectId: 'a', nodes: [source], selectedNodeIds: [source.id], showToast: vi.fn() });

    await useAppStore.getState().duplicateSelectedNodes();

    const duplicate = useAppStore.getState().nodes.find((item) => item.id !== source.id);
    expect(duplicate?.data).toMatchObject({ status: 'idle', outpaintInput });
    expect(duplicate?.data.outpaintInput).not.toBe(outpaintInput);
    expect(duplicate?.data.imageUrl).toBeUndefined();
    expect(duplicate?.data.filePath).toBeUndefined();
    expect(source.data.imageUrl).toBe('asset:///data/a/original.png');
  });

  it('复制组内生成节点的配置和源素材文件，并沿用组和连线映射', async () => {
    const groupId = 'group';
    const group = { ...node(groupId), type: 'group',
      data: { label: '素材组', type: 'comment' as const, groupId } };
    const generator = { ...node('generator'), parentId: groupId,
      data: { ...node('generator').data, prompt: '描述参考图', output: '原结果' } };
    const asset = mediaNode('asset', 'a');
    asset.parentId = groupId;
    asset.data.role = 'source';
    const reference = node('reference');
    const incoming: Edge = { id: 'incoming', source: reference.id, target: generator.id };
    const internal: Edge = { id: 'internal', source: asset.id, target: generator.id };
    const initialNodes = [group, asset, generator, reference];
    useAppStore.setState({
      currentProjectId: 'a', nodes: initialNodes, selectedNodeIds: [groupId], showToast: vi.fn(),
      groups: [{ id: groupId, name: '素材组', nodeIds: [asset.id, generator.id], color: '#6366f1', createdAt: 1 }],
      edges: [incoming, internal],
    });

    await useAppStore.getState().duplicateSelectedNodes();

    const { nodes, groups, edges } = useAppStore.getState();
    const duplicates = nodes.filter((item) => !initialNodes.some(({ id }) => id === item.id));
    expect(duplicates).toHaveLength(3);
    const groupCopy = duplicates.find((item) => item.type === 'group');
    const assetCopy = duplicates.find((item) => item.data.label === 'asset');
    const generatorCopy = duplicates.find((item) => item.data.label === 'generator');
    expect(assetCopy).toMatchObject({ parentId: groupCopy?.id,
      data: { role: 'source', status: 'success', filePath: '/data/a/copied.png', imageUrl: 'asset:///data/a/copied.png' } });
    expect(generatorCopy).toMatchObject({ parentId: groupCopy?.id, data: { status: 'idle', prompt: '描述参考图' } });
    expect(generatorCopy?.data.output).toBeUndefined();
    expect(groups.find((item) => item.id === groupCopy?.id)?.nodeIds).toEqual([assetCopy?.id, generatorCopy?.id]);
    expect(edges).toEqual(expect.arrayContaining([incoming, internal,
      expect.objectContaining({ source: reference.id, target: generatorCopy?.id }),
      expect.objectContaining({ source: assetCopy?.id, target: generatorCopy?.id })]));
  });

  it('普通复制粘贴仍复制已生成的图片文件', async () => {
    const source = mediaNode('generator', 'a');
    useAppStore.setState({ currentProjectId: 'a', nodes: [source], selectedNodeIds: [source.id], showToast: vi.fn() });

    expect(useAppStore.getState().copySelectedNodes()).toBe(true);
    await useAppStore.getState().pasteNodes({ x: 30, y: 30 });

    const pasted = useAppStore.getState().nodes.find((item) => item.id !== source.id);
    expect(pasted?.data).toMatchObject({
      status: 'success', filePath: '/data/a/copied.png', imageUrl: 'asset:///data/a/copied.png',
    });
  });

  it('只复制组内一个节点时同步原组成员，撤销和重做一起还原', async () => {
    const group = { ...node('group'), type: 'group', data: { ...node('group').data, groupId: 'group' } };
    const child = { ...node('child'), parentId: group.id };
    useAppStore.setState({
      currentProjectId: 'a', nodes: [group, child], selectedNodeIds: [child.id],
      groups: [{ id: group.id, name: '分组', nodeIds: [child.id], color: '#6366f1', createdAt: 1 }],
    });

    await useAppStore.getState().duplicateSelectedNodes();

    const duplicate = useAppStore.getState().nodes.find((item) => item.id !== group.id && item.id !== child.id)!;
    expect(duplicate.parentId).toBe(group.id);
    expect(useAppStore.getState().groups[0].nodeIds).toEqual([child.id, duplicate.id]);
    expect(await useAppStore.getState().undo()).toBe(true);
    expect(useAppStore.getState().groups[0].nodeIds).toEqual([child.id]);
    expect(await useAppStore.getState().redo()).toBe(true);
    expect(useAppStore.getState().groups[0].nodeIds).toEqual([child.id, duplicate.id]);
    useAppStore.getState().deleteNode(child.id);
    await vi.waitFor(() => expect(useAppStore.getState().nodes.map(({ id }) => id)).toEqual([group.id, duplicate.id]));
    expect(useAppStore.getState().groups[0].nodeIds).toEqual([duplicate.id]);
  });
});

describe('modifier-drag duplication', () => {
  it('moves only the new identity and restores the entire duplication with one undo', async () => {
    const source = { ...node('original'), selected: true, position: { x: 40, y: 60 },
      data: { ...node('original').data, displayId: 87 } };
    useAppStore.setState({ nodes: [source], selectedNodeIds: ['original'] });
    useAppStore.getState().commitToHistory();
    const drag = createNodeDuplicateDrag(useAppStore.getState, source.id);
    const move = (x: number, dragging: boolean) => useAppStore.getState().onNodesChange(drag.mapChanges([
      { type: 'position', id: source.id, position: { x, y: 200 }, dragging },
    ]));
    move(100, true);
    await Promise.resolve();
    move(300, true);
    expect(useAppStore.getState().nodes.find((item) => item.id === source.id)).toMatchObject(source);
    expect(useAppStore.getState().nodes.find((item) => item.id === source.id)?.data).toBe(source.data);
    expect(drag.getNode()?.position).toEqual({ x: 300, y: 200 });
    move(320, false);
    const clone = await drag.finish();
    expect(clone).toMatchObject({ position: { x: 320, y: 200 }, dragging: false, selected: true,
      data: { displayId: 88 } });
    expect(useAppStore.getState().nodes.find((item) => item.id === source.id)).toMatchObject({
      position: { x: 40, y: 60 }, data: { displayId: 87 }, selected: false,
    });
    expect(useAppStore.getState().selectedNodeIds).toEqual([clone!.id]);
    expect(await useAppStore.getState().undo()).toBe(true);
    expect(useAppStore.getState().nodes).toHaveLength(1);
    expect(useAppStore.getState().nodes[0]).toMatchObject({ id: source.id, position: source.position,
      data: { displayId: 87 } });
    expect(await useAppStore.getState().redo()).toBe(true);
    expect(useAppStore.getState().nodes.find((item) => item.id === clone!.id)?.position)
      .toEqual({ x: 320, y: 200 });
  });

  it('creates an empty media node at the latest drop position without copying files', async () => {
    fileMocks.copyFileToProjectData.mockRejectedValue(new Error('copy failed'));
    const source = mediaNode('source', 'a');
    source.data = { ...source.data,
      prompt: '把 @{reference:参考图} 改成森林风格', model: 'image-model', provider: 'image-provider',
      imageSize: '2K', aspectRatio: '9:16', batchCount: 2,
      workflowId: 'workflow', workflowInputs: { '1/prompt': '森林' },
      runninghubModelParameters: { strength: '0.8' },
      cameraSettings: { lens: '50mm' },
      mattingMask: 'data:mask', annotation: 'data:annotation',
      outpaintInput: { url: 'asset://localhost/data/a/padding.png', assetId: 'padding-a', relativePath: 'padding.png', width: 1440, height: 2560 },
      imageWidth: 1440, imageHeight: 2560, sourceUrl: 'https://example.test/result.png',
      fileName: 'original.png', output: 'https://example.test/result.png',
      artifactId: 'artifact', mediaVersion: 3, batchGroupId: 'old-batch',
      runninghubOutputs: [{ kind: 'image', url: 'asset:///workflow.png', filePath: '/data/a/workflow.png' }],
      workflowApiOutputs: [{ kind: 'image', url: 'asset:///workflow-api.png' }],
      runninghubStage: '已完成', workflowApiStage: '已完成',
      dramaAssetId: 'old-character',
      characterLibraryLinks: [{ scope: 'global', characterId: 'character', referenceImageId: 'reference' }],
    };
    const originalData = structuredClone(source.data);
    const showToast = vi.fn();
    useAppStore.setState({ currentProjectId: 'a', nodes: [source], showToast });
    const drag = createNodeDuplicateDrag(useAppStore.getState, source.id);
    useAppStore.getState().onNodesChange(drag.mapChanges([
      { type: 'position', id: source.id, position: { x: 200, y: 300 }, dragging: true },
    ]));
    useAppStore.getState().onNodesChange(drag.mapChanges([
      { type: 'position', id: source.id, position: { x: 400, y: 500 }, dragging: false },
    ]));
    const clone = await drag.finish();
    expect(clone).toMatchObject({ position: { x: 400, y: 500 }, dragging: false,
      data: { status: 'idle', prompt: originalData.prompt, model: 'image-model', provider: 'image-provider',
        imageSize: '2K', aspectRatio: '9:16', batchCount: 2,
        workflowId: 'workflow', workflowInputs: { '1/prompt': '森林' },
        runninghubModelParameters: { strength: '0.8' }, cameraSettings: { lens: '50mm' } } });
    for (const field of ['output', 'filePath', 'fileName', 'imageUrl', 'thumbnailUrl', 'sourceUrl',
      'assetId', 'relativePath', 'artifactId', 'mediaVersion', 'batchGroupId',
      'imageWidth', 'imageHeight', 'mattingMask', 'annotation', 'outpaintInput', 'dramaAssetId', 'characterLibraryLinks',
      'runninghubOutputs', 'runninghubStage', 'workflowApiOutputs', 'workflowApiStage']) {
      expect(clone?.data[field], field).toBeUndefined();
    }
    expect(clone?.data.workflowInputs).not.toBe(source.data.workflowInputs);
    expect(fileMocks.copyFileToProjectData).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(useAppStore.getState().nodes.find((item) => item.id === source.id)).toMatchObject(source);
    expect(source.data).toEqual(originalData);
  });

  const contentCases: { type: NodeType; content: Partial<BaseNodeData>; config?: Partial<BaseNodeData> }[] = [
    { type: 'ai-text', content: { output: '已生成的正文' } },
    { type: 'ai-markdown', content: { output: '# 已生成的文档', filePath: '/data/a/doc.md' } },
    { type: 'ai-video', content: { videoUrl: 'asset:///video.mp4', videoBatchFingerprint: 'old-result',
      shotlistProductionSource: { nodeId: 'sheet', rowId: 'shot', kind: 'video', durationSync: 'auto' } },
      config: { seedanceDuration: 5, generateAudio: true,
        videoReferences: [{ id: 'reference', url: 'asset:///reference.png', kind: 'frame', role: 'first_frame' }] } },
    { type: 'ai-audio', content: { audioUrl: 'asset:///music.mp3', musicClipId: 'clip' },
      config: { musicTitle: '森林', musicLyrics: '歌词', musicDuration: 60, audioSpeed: 1.2 } },
    { type: 'ai-panorama', content: { imageUrl: 'asset:///panorama.png' } },
    { type: 'ai-animation', content: { imageUrl: 'asset:///sheet.png',
      animationSheet: { cols: 4, rows: 2, frameCount: 8, action: 'walk' },
      animationEdits: [{ sourceIndex: 0, enabled: true, offsetX: 1, offsetY: 2 }] },
      config: { animationAction: 'walk', animationFrames: 8, animationFps: 12,
        animationProcessing: { chromaKey: 'auto', keyThreshold: 40, segmentation: 'grid', alignment: 'foot', ground: true, margin: 4 } } },
    { type: 'ai-storyboard', content: { imageUrl: 'asset:///grid.png', storyboardExtracted: [true],
      storyboardOverrides: [{ url: 'asset:///override.png', filePath: '/data/a/override.png' }] },
      config: { storyboardCols: 3, storyboardRows: 3, storyboardColPositions: [30, 60] } },
    { type: 'ai-shotlist', content: { shotlistRows: [{ id: 'shot', shotNo: '1', content: '已有镜头' }],
      shotlistScriptSource: { episodeId: 'episode', nodeId: 'script' } },
      config: { shotlistColumns: ['shotNo', 'content'], shotlistColumnRatios: { content: 2 } } },
    { type: 'plugin-node', content: { output: '插件结果', pluginOutputs: { text: '插件结果' } },
      config: { pluginId: 'plugin', pluginNodeId: 'node', pluginValues: { strength: 2 } } },
    { type: 'source-image', content: { imageUrl: 'asset:///input.png' }, config: { role: 'source' } },
    { type: 'source-video', content: { videoUrl: 'asset:///input.mp4' }, config: { role: 'source' } },
    { type: 'source-audio', content: { audioUrl: 'asset:///input.mp3' }, config: { role: 'source' } },
    { type: 'source-text', content: { output: '已有输入文本' }, config: { role: 'source' } },
  ];
  it.each(contentCases)('clears $type content and loading state while preserving configuration', async ({ type, content, config }) => {
    const source: Node<BaseNodeData> = { ...node('source'), type,
      data: { label: 'source', type, prompt: '复用提示词', status: 'loading', error: '旧错误', ...content, ...config } };
    useAppStore.setState({ nodes: [source], showToast: vi.fn() });
    const drag = createNodeDuplicateDrag(useAppStore.getState, source.id);
    const clone = await drag.finish();
    expect(clone?.data).toMatchObject({ label: 'source', type, prompt: '复用提示词', status: 'idle', ...config });
    expect(clone?.data.error).toBeUndefined();
    for (const field of Object.keys(content)) expect(clone?.data[field], field).toBeUndefined();
    expect(source.data.status).toBe('loading');
    expect(source.data).toMatchObject(content);
    expect(fileMocks.copyFileToProjectData).not.toHaveBeenCalled();
  });

  it('does not apply a completed drag to a different project', async () => {
    useAppStore.setState({ currentProjectId: 'a', nodes: [node('source')] });
    const drag = createNodeDuplicateDrag(useAppStore.getState, 'source');
    await Promise.resolve();
    useAppStore.setState({ currentProjectId: 'b', nodes: [node('other')] });
    expect(await drag.finish()).toBeUndefined();
    expect(useAppStore.getState().nodes.map((item) => item.id)).toEqual(['other']);
  });

  it('preserves original group membership and adds the clone independently', async () => {
    useAppStore.setState({ nodes: [node('source')], groups: [{ id: 'group', name: 'group',
      nodeIds: ['source'], color: '#6366f1', createdAt: 1 }] });
    const cloneId = await useAppStore.getState().duplicateNode('source');
    expect(useAppStore.getState().groups[0].nodeIds).toEqual(['source', cloneId]);
  });
  it('does not publish a late copy into a different project', async () => {
    let finish!: (value: unknown) => void;
    fileMocks.copyFileToProjectData.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    useAppStore.setState({ currentProjectId: 'a', nodes: [mediaNode('source', 'a')], showToast: vi.fn() });
    const pending = useAppStore.getState().duplicateNode('source');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    useAppStore.setState({ currentProjectId: 'b', nodes: [] });
    finish({ filePath: '/data/a/copy.png', assetUrl: 'asset:///data/a/copy.png' });
    await pending;
    expect(useAppStore.getState().nodes).toHaveLength(0);
    expect(fileMocks.moveToUndoTrash).toHaveBeenCalledWith('/data/a/copy.png');
  });

  it('does not replace a newly generated result while an older copy is pending', async () => {
    let finish!: (value: unknown) => void;
    fileMocks.copyFileToProjectData.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    useAppStore.setState({ currentProjectId: 'a', nodes: [mediaNode('source', 'a')], showToast: vi.fn() });
    const pending = useAppStore.getState().duplicateNode('source');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    useAppStore.getState().updateNodeData('source', { filePath: '/data/a/new.png', imageUrl: 'asset:///data/a/new.png' });
    finish({ filePath: '/data/a/copy.png', assetUrl: 'asset:///data/a/copy.png' });
    await pending;
    expect(useAppStore.getState().nodes).toHaveLength(1);
    expect(useAppStore.getState().nodes[0].data.filePath).toBe('/data/a/new.png');
  });

  it('keeps incoming connections on both nodes without inheriting outgoing connections', async () => {
    const incomingEdge: Edge = {
      id: 'edge-source-dragged',
      source: 'source',
      target: 'dragged',
      sourceHandle: 'output',
      targetHandle: 'prompt',
      type: 'smoothstep',
      animated: true,
      data: { channel: 'reference' },
    };
    useAppStore.setState({
      nodes: [node('source'), node('dragged'), node('downstream')],
      edges: [
        incomingEdge,
        { id: 'edge-dragged-downstream', source: 'dragged', target: 'downstream' },
      ],
    });

    await createNodeDuplicateDrag(useAppStore.getState, 'dragged').finish();

    const draggedClone = useAppStore.getState().nodes.find((item) => (
      !['source', 'dragged', 'downstream'].includes(item.id)
    ));
    expect(draggedClone).toBeDefined();

    const incomingEdges = useAppStore.getState().edges.filter((edge) => edge.source === 'source');
    expect(incomingEdges).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: draggedClone?.id }),
      expect.objectContaining({
        target: 'dragged',
        sourceHandle: 'output',
        targetHandle: 'prompt',
        type: 'smoothstep',
        animated: true,
        data: { channel: 'reference' },
      }),
    ]));
    expect(useAppStore.getState().edges).not.toContainEqual(expect.objectContaining({
      source: draggedClone?.id,
      target: 'downstream',
    }));
    expect(useAppStore.getState().edges).toContainEqual(expect.objectContaining({
      source: 'dragged',
      target: 'downstream',
    }));
    expect(useAppStore.getState().edges.find((edge) => edge.id === incomingEdge.id)).toBe(incomingEdge);
  });

  it('clears director results and scenes while preserving runtime and generation settings', async () => {
    const source = directorNode('director-source', 'blender', 'loading');
    source.data = { ...source.data,
      directorScene: { schemaVersion: 1, sceneId: 'scene', revision: 1,
        relativePath: 'director/scenes/scene.json', sha256: 'a'.repeat(64), bytes: 512 },
      directorPrevisScene: { kind: 'project-file', relativePath: 'director/previs/previs.json', sha256: 'b'.repeat(64), bytes: 512 },
      directorResultManifest: { schemaVersion: 1, sceneId: 'scene', sceneRevision: 1, sceneSha256: 'a'.repeat(64),
        manifestRevision: 1, relativePath: 'director/results/manifest.json', sha256: 'c'.repeat(64), bytes: 512 },
      directorPrevisPrompt: '树林中的双人镜头', directorPrevisModel: 'previs-model', directorPrevisProvider: 'provider',
    };
    useAppStore.setState({ nodes: [source], edges: [] });
    const clone = await createNodeDuplicateDrag(useAppStore.getState, source.id).finish();
    expect(clone?.data).toMatchObject({ directorRuntimeKind: 'blender', directorInstanceId: clone?.id,
      directorStatus: 'idle', status: 'idle', directorPrevisPrompt: '树林中的双人镜头',
      directorPrevisModel: 'previs-model', directorPrevisProvider: 'provider' });
    expect(clone?.data.directorInstanceId).not.toBe(source.data.directorInstanceId);
    expect(clone?.data.directorScene).toBeUndefined();
    expect(clone?.data.directorPrevisScene).toBeUndefined();
    expect(clone?.data.directorResultManifest).toBeUndefined();
    expect(clone?.data.directorCaptureUrls).toBeUndefined();
    expect(clone?.data.directorCaptureFilePaths).toBeUndefined();
    expect(clone?.data.imageUrl).toBeUndefined();
    expect(clone?.data.videoUrl).toBeUndefined();
    expect(useAppStore.getState().directorDeskRuntimeRequest).toBeNull();
  });

  it('preserves authored canvas note content during drag duplication', async () => {
    const source: Node<BaseNodeData> = { ...node('note'), type: 'canvas-note',
      data: { label: '笔记', type: 'canvas-note', note: createCanvasNoteData('text', { text: '手写内容' }) } };
    useAppStore.setState({ nodes: [source] });
    const clone = await createNodeDuplicateDrag(useAppStore.getState, source.id).finish();
    expect(clone?.data.note).toEqual(source.data.note);
    expect(clone?.data.note).not.toBe(source.data.note);
  });

  it('keeps director media on ordinary duplication while resetting the cloned runtime session', () => {
    const source = directorNode('director-dragged', 'lightweight-web', 'loading');
    useAppStore.setState({ nodes: [source], edges: [] });

    useAppStore.getState().duplicateNode(source.id);

    const clone = useAppStore.getState().nodes.find((item) => item.id !== source.id);
    expect(clone).toBeDefined();
    expect(clone?.data).toMatchObject({
      directorRuntimeKind: 'lightweight-web',
      directorInstanceId: clone?.id,
      directorStatus: 'idle',
      status: 'success',
      directorCaptureUrls: ['asset:///director/frame-a.png'],
      imageUrl: 'asset:///director/frame-a.png',
      videoUrl: 'asset:///director/reference.mp4',
    });
    expect(clone?.data.error).toBeUndefined();
    expect(clone?.data.directorCaptureUrls).not.toBe(source.data.directorCaptureUrls);
    expect(useAppStore.getState().directorDeskRuntimeRequest).toBeNull();
  });
});

describe('cross-project paste (跨项目粘贴)', () => {
  it('重建复制时的内部连线，忽略目标项目同 ID 的连线与源项目外部节点', async () => {
    const from = node('from'), to = node('to'), outside = node('outside');
    useAppStore.setState({
      currentProjectId: 'a', nodes: [from, to, outside], selectedNodeIds: [from.id, to.id],
      edges: [
        { id: 'internal', source: from.id, target: to.id, sourceHandle: 'out', targetHandle: 'prompt' },
        { id: 'external', source: outside.id, target: to.id },
      ],
    });
    useAppStore.getState().copySelectedNodes();
    const collision = { id: 'collision', source: to.id, target: from.id };
    useAppStore.setState({ currentProjectId: 'b', nodes: [from, to, outside], edges: [collision] });

    await useAppStore.getState().pasteNodes({ x: 0, y: 0 });

    const { nodes, edges } = useAppStore.getState();
    expect(nodes).toHaveLength(5);
    const [newFrom, newTo] = nodes.slice(3);
    expect(edges).toEqual([collision, expect.objectContaining({
      source: newFrom.id, target: newTo.id, sourceHandle: 'out', targetHandle: 'prompt',
    })]);
    expect(edges[1].id).not.toBe('internal');
  });

  it.each([true, false])('分镜快照使用复制时显示的文件，同选源节点时复用新节点的文件（%s）', async (withSources) => {
    const image = mediaNode('image', 'a');
    const video: Node<BaseNodeData> = { ...node('video'), type: 'source-video', data: {
      type: 'source-video', label: '成片', filePath: '/a/clip.mp4', videoUrl: 'asset://localhost/a/clip.mp4',
      shotlistProductionSource: { nodeId: 'sheet', rowId: 'r', kind: 'video' },
    } };
    const sheet: Node<BaseNodeData> = { ...node('sheet'), type: 'ai-shotlist', data: {
      type: 'ai-shotlist', label: '分镜', shotlistRows: [{ id: 'r', shotNo: '1',
        frame: { kind: 'image', nodeId: 'image', filePath: '/a/stale.png' },
        video: { kind: 'video', nodeId: 'video', assetId: 'old', relativePath: 'stale.mp4' } }],
    } };
    const nodes = [sheet, image, video];
    fileMocks.copyFileToProjectData.mockImplementation(async (path: string) => {
      const filePath = '/b/' + path.split('/').at(-1);
      return { filePath, assetUrl: `asset://localhost${filePath}` };
    });
    useAppStore.setState({ currentProjectId: 'a', nodes, selectedNodeIds: withSources ? nodes.map((n) => n.id) : ['sheet'] });
    useAppStore.getState().copySelectedNodes();
    useAppStore.setState({ currentProjectId: 'b', nodes: [node('image')], edges: [] });
    await useAppStore.getState().pasteNodes({ x: 0, y: 0 });
    const inserted = useAppStore.getState().nodes;
    const copied = inserted.find((n) => n.type === 'ai-shotlist')!;
    const row = copied.data.shotlistRows![0];
    expect(fileMocks.copyFileToProjectData).toHaveBeenCalledTimes(2);
    expect(row.frame).toMatchObject({ filePath: '/b/original.png', url: 'asset://localhost/b/original.png' });
    expect(row.video).toMatchObject({ filePath: '/b/clip.mp4', url: 'asset://localhost/b/clip.mp4' });
    expect(row.frame?.nodeId).not.toBe('image');
    expect(row.video?.assetId).toBeUndefined();
    expect(row.video?.relativePath).toBeUndefined();
    expect(inserted.find((n) => n.id === row.frame?.nodeId)?.data.filePath).toBe(withSources ? row.frame?.filePath : undefined);
    expect(inserted.find((n) => n.id === row.video?.nodeId)?.data.shotlistProductionSource?.nodeId).toBe(withSources ? copied.id : undefined);
    expect(sheet.data.shotlistRows![0].frame!.filePath).toBe('/a/stale.png');
  });
  it('把媒体文件复制到目标项目，副本不再引用源项目', async () => {
    useAppStore.setState({
      currentProjectId: 'project-a',
      nodes: [mediaNode('media', 'project-a')],
      edges: [],
      selectedNodeIds: ['media'],
      showToast: vi.fn(),
    });
    useAppStore.getState().copySelectedNodes();

    useAppStore.setState({ currentProjectId: 'project-b', nodes: [], edges: [] });
    useAppStore.getState().pasteNodes({ x: 30, y: 30 });

    await vi.waitFor(() => expect(fileMocks.copyFileToProjectData).toHaveBeenCalledTimes(1));
    expect(fileMocks.copyFileToProjectData)
      .toHaveBeenCalledWith('/data/project-a/original.png', 'project-b', { redactErrors: true });
    await vi.waitFor(() => {
      expect(useAppStore.getState().nodes[0].data.filePath).toBe('/data/project-b/copied.png');
    });

    const pasted = useAppStore.getState().nodes[0];
    // 源项目的资产身份必须清掉，否则保存时会把副本认成源项目那份资产
    expect(pasted.data.assetId).toBeUndefined();
    expect(pasted.data.relativePath).toBeUndefined();
    expect(pasted.data.imageUrl).toBe('asset:///data/project-b/copied.png');
    expect(pasted.data.thumbnailUrl).toBe('asset:///data/project-b/copied.png');
  });

  it('复制失败时不插入共享源文件的副本', async () => {
    fileMocks.copyFileToProjectData.mockResolvedValue(null);
    const showToast = vi.fn();
    useAppStore.setState({
      currentProjectId: 'project-a',
      nodes: [mediaNode('media', 'project-a')],
      edges: [],
      selectedNodeIds: ['media'],
      showToast,
    });
    useAppStore.getState().copySelectedNodes();

    useAppStore.setState({ currentProjectId: 'project-b', nodes: [], edges: [], showToast });
    await useAppStore.getState().pasteNodes({ x: 30, y: 30 });
    expect(useAppStore.getState().nodes).toHaveLength(0);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('复制失败'), 'error');
  });

  it('同项目内粘贴也复制独立文件', async () => {
    useAppStore.setState({
      currentProjectId: 'project-a',
      nodes: [mediaNode('media', 'project-a')],
      edges: [],
      selectedNodeIds: ['media'],
      showToast: vi.fn(),
    });
    useAppStore.getState().copySelectedNodes();
    await useAppStore.getState().pasteNodes({ x: 30, y: 30 });
    expect(fileMocks.copyFileToProjectData).toHaveBeenCalledTimes(1);
    const pasted = useAppStore.getState().nodes.find((item) => item.id !== 'media');
    expect(pasted?.data.filePath).toBe('/data/project-a/copied.png');
  });

  it('复制后编辑源节点不会改到剪贴板内容', () => {
    useAppStore.setState({
      currentProjectId: 'project-a',
      nodes: [node('text')],
      edges: [],
      selectedNodeIds: ['text'],
      showToast: vi.fn(),
    });
    useAppStore.getState().copySelectedNodes();
    useAppStore.getState().updateNodeData('text', { label: '改过的标题' });

    expect(useAppStore.getState().clipboard.nodes[0].data.label).toBe('text');
  });
});
