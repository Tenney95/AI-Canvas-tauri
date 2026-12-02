/**
 * assetUsageService — 回归测试：asset usage identity matching。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../../src/services/chat/assistantScope';
import type { AssetUsageTarget } from '../../src/types/assetUsage';
const io = vi.hoisted(() => ({ projects: vi.fn(), project: vi.fn(), globals: vi.fn(), details: vi.fn(), nativeCapture: vi.fn(), retired: vi.fn(), history: vi.fn(),
  conversations: vi.fn(), messages: vi.fn(), tasks: vi.fn(), recoveries: vi.fn(), editorIndex: vi.fn(), editors: vi.fn(),
  nativeCatalog: [] as unknown[],
  state: { value: {} as Record<string, unknown> } }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(async () => '/data/secondary'),
}));
vi.mock('../../src/services/projectModelRouter', () => ({ listProjectCatalog: async () => [
  ...(await io.projects()).map((project: unknown) => ({ dataModel: 'legacy', project })), ...io.nativeCatalog,
] }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({ readNativeProjectCapture: io.nativeCapture, listNativeRetiredCanvasIds: io.retired }));
vi.mock('../../src/services/indexedDb/nativeVideoEditorRepository', () => ({ indexNativeVideoEditorProjectsByCanvas: io.editorIndex }));
vi.mock('../../src/services/indexedDb/projectImportRepository', () => ({ visitProjectImportRecoveries: io.recoveries }));
vi.mock('../../src/services/fileService', () => ({ getBaseDir: async () => '/base', getProjectDataDir: async (id: string) => `/data/${id}`,
  joinPath: (...parts: string[]) => parts.join('/') }));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => io.state.value } }));
vi.mock('../../src/services/indexedDbService', () => ({
  getAllProjects: io.projects, getProjectById: io.project, getAllGlobalCharacters: io.globals,
  getAllGlobalDramaAssets: async () => [], getHistoryEntriesPage: io.history,
  getProjectConversations: io.conversations, getConversationMessages: io.messages,
  getProjectAgentTasks: io.tasks, listVideoEditorProjectsByProject: io.editors, getAllWorkflows: async () => [], getAllPresets: async () => [],
  getAssetImageRecords: async (_signal: AbortSignal | undefined, matches: (record: unknown) => boolean) => (await io.details()).filter(matches),
}));
import { assetUsageFileTreesOverlap, loadAssetDirectoryUsage, loadAssetUsage, matchesAssetUsage } from '../../src/services/assetUsageService';
const file: AssetUsageTarget = { kind: 'file', path: 'D:/media/a b.png', assetId: 'file-a', name: '图' };
beforeEach(() => {
  vi.clearAllMocks(); io.projects.mockResolvedValue([{ id: 'project', name: '项目' }]); io.globals.mockResolvedValue([]); io.details.mockResolvedValue([]);
  io.nativeCatalog = []; io.retired.mockResolvedValue([]); io.history.mockResolvedValue({ records: [], hasMore: false });
  io.conversations.mockResolvedValue([]); io.messages.mockResolvedValue({ messages: [], total: 0 });
  io.tasks.mockResolvedValue([]);
  io.editorIndex.mockResolvedValue(() => []); io.editors.mockResolvedValue([]);
  io.recoveries.mockResolvedValue(undefined);
  io.state.value = { currentProjectId: 'project', projects: [{ id: 'project', name: '项目' }], projectName: '项目', nodes: [],
    dramaAssets: { characters: [], scenes: [], props: [] }, globalCharacters: [], globalScenes: [], globalProps: [], history: [], messages: [], workflows: [], userPresets: [] };
});
describe('asset usage identity matching', () => {
  it('checks a whole directory by absolute path ancestry, encoded mentions and owned asset IDs', () => {
    const target = { kind: 'file' as const, path: 'D:/data/retired', name: '', directoryAssetIds: new Set(['asset-owned']) };
    expect(matchesAssetUsage({ filePath: 'd:\\DATA\\retired\\images\\asset.png' }, target)).toBe(true);
    expect(matchesAssetUsage(`参考 @asset{${encodeURIComponent('D:/data/retired/refs/图.png')}}`, target)).toBe(true);
    expect(matchesAssetUsage({ imageAssetId: 'asset-owned' }, target)).toBe(true);
    expect(matchesAssetUsage({ imageRelativePath: '../retired/refs/图.png' }, target, { root: 'D:/data/active' })).toBe(true);
    expect(matchesAssetUsage({ filePath: 'D:/data/retired-other/asset.png' }, target)).toBe(false);
    expect(assetUsageFileTreesOverlap('D:/data', target.path)).toBe(true);
    expect(assetUsageFileTreesOverlap('D:/data/retired-other', target.path)).toBe(false);
  });

  it('protects persisted general assistant messages and tasks when checking a directory for recycling', async () => {
    io.projects.mockResolvedValue([]);
    Object.assign(io.state.value, { currentProjectId: null, projects: [], projectLoadStatus: 'ready', edges: [], groups: [], conversations: [] });
    io.conversations.mockImplementation(async (_id: string, options?: { includeDeleted?: boolean }) =>
      options?.includeDeleted ? [{ id: 'general' }, { id: 'general-trash', deletedAt: 1 }] : [{ id: 'general' }]);
    io.messages.mockImplementation(async (id: string) => ({ messages: [{ id, content: `@asset{${encodeURIComponent(file.path)}}` }], total: 1 }));
    io.tasks.mockResolvedValue([{ id: 'general-task', input: { assetId: 'owned' } }]);

    expect((await loadAssetUsage(file)).locations).toEqual([]);
    expect(io.conversations).not.toHaveBeenCalled();
    const report = await loadAssetDirectoryUsage('D:/media', new Set(['owned']), new Set());
    expect(io.conversations).toHaveBeenCalledTimes(1);
    expect(io.conversations).toHaveBeenCalledWith(GENERAL_ASSISTANT_SCOPE_ID, { includeDeleted: true });
    expect(io.tasks).toHaveBeenCalledWith(GENERAL_ASSISTANT_SCOPE_ID);
    expect(report.locations.map(({ key }) => key)).toEqual(['chat:general', 'chat:general-trash', 'task:general-task']);
  });

  it('目录回收一次读取多个旧作品的恢复点，只报告所属主作品', async () => {
    const projects = [{ id: 'a', name: '甲' }, { id: 'e', name: '分集', parentId: 'a' }, { id: 'b', name: '乙' }];
    io.projects.mockResolvedValue(projects);
    io.project.mockImplementation(async (id: string) => ({ ...projects.find((p) => p.id === id), nodes: [] }));
    Object.assign(io.state.value, { currentProjectId: null, projects, projectLoadStatus: 'ready', edges: [], groups: [], conversations: [] });
    io.recoveries.mockImplementation(async (visit) => {
      for (const ownerId of ['b', 'e', 'missing', 'b']) visit({ ownerId, records: [{ filePath: file.path }] });
    });
    const report = await loadAssetDirectoryUsage('D:/media', new Set(), new Set());
    expect(io.recoveries).toHaveBeenCalledTimes(1);
    expect(report.locations.map(({ key }) => key)).toEqual(['legacy-content:b']);
  });

  it('matches encoded asset tokens and exact local identities without matching names or partial paths', () => {
    expect(matchesAssetUsage(`参考 @asset{${encodeURIComponent(file.path)}}`, file)).toBe(true);
    expect(matchesAssetUsage('参考 @asset{D%3A%2Fmedia%2Fother%2Fa%20b.png}', file)).toBe(false);
    expect(matchesAssetUsage('参考 @asset{%ZZ}', file)).toBe(false);
    expect(matchesAssetUsage({ imageAssetId: 'file-a' }, file)).toBe(true);
    expect(matchesAssetUsage({ imageRelativePath: 'a b.png' }, file, { root: 'D:/media' })).toBe(true);
    expect(matchesAssetUsage({ name: 'a b.png' }, file)).toBe(false);
  });

  it('扩图垫图的独立素材根覆盖画布根，未知根不按当前画布路径猜测', () => {
    const roots = new Map([['primary', 'D:/media'], ['child', 'D:/child']]);
    const value = { storageRootRef: 'child', outpaintInput: { storageRootRef: 'primary', relativePath: 'a b.png' } };
    expect(matchesAssetUsage(value, file, { root: 'D:/child', roots })).toBe(true);
    expect(matchesAssetUsage(value, { ...file, path: 'D:/child/a b.png' }, { root: 'D:/child', roots })).toBe(false);
    expect(matchesAssetUsage({ outpaintInput: { storageRootRef: 'unknown', relativePath: 'a b.png' } },
      file, { root: 'D:/media', roots })).toBe(false);
  });
  it('resolves same-ID creative mentions by the real kind priority and project owner', () => {
    const character: AssetUsageTarget = { kind: 'creative', scope: 'project', ownerId: 'series', assetKind: 'character', assetId: 'same', name: '人物' };
    const scene: AssetUsageTarget = { ...character, assetKind: 'scene' };
    const context = { ownerId: 'series', projectKinds: new Map([['same', 'character' as const]]) };
    expect(matchesAssetUsage('@drama{same#all:同名}', character, context)).toBe(true);
    expect(matchesAssetUsage('@drama{same:同名}', scene, context)).toBe(false);
    expect(matchesAssetUsage('@drama{same:同名}', character, { ...context, ownerId: 'other' })).toBe(false);
    expect(matchesAssetUsage('@drama{global/same:同名}', character, context)).toBe(false);
  });
  it('follows only explicitly supplied source output IDs and resolved creative file IDs', () => {
    expect(matchesAssetUsage('@{source:图}', file, { nodeIds: new Set(['source']) })).toBe(true);
    expect(matchesAssetUsage('@{other:图}', file, { nodeIds: new Set(['source']) })).toBe(false);
    const card = { id: 'card', kind: 'character', primaryReferenceImageId: 'a', referenceImages: [
      { id: 'a', imageUrl: file.path }, { id: 'b', imageUrl: 'D:/other.png' }], voiceClips: [{ id: 'v1', audioUrl: file.path }, { id: 'v2', audioUrl: 'D:/other.wav' }] };
    const context = { globalAssets: new Map([['card', card]]) };
    expect(matchesAssetUsage('@drama{global/card#all:角色}', file, context)).toBe(true);
    expect(matchesAssetUsage('@drama{global/card#b:角色}', file, context)).toBe(false);
    expect(matchesAssetUsage('@drama{global/card#voice/v2:角色}', file, context)).toBe(false);
    const legacy = { id: 'legacy', imageUrl: 'D:/other.png', voiceClips: [{ id: 'v1', audioUrl: file.path, sourceNodeId: 'voice' }] };
    const legacyContext = { projectAssets: new Map([['legacy', legacy]]), nodes: new Map([['voice', { data: { audioUrl: 'D:/new.wav' } }]]) };
    expect(matchesAssetUsage('@drama{legacy:角色}', file, legacyContext)).toBe(false);
    expect(matchesAssetUsage('@drama{legacy#voice/v1:角色}', file, legacyContext)).toBe(true);
  });
  it('keeps saved and live source output maps separate, and aggregates multiple targets in one project read', async () => {
    const card = { id: 'card', kind: 'character', name: '角色', referenceImages: [{ id: 'ref', sourceNodeId: 'source' }] };
    io.project.mockResolvedValue({ id: 'project', name: '项目', nodes: [{ id: 'source', type: 'source-image', data: { filePath: file.path, label: '旧图' } }],
      dramaAssets: { characters: [card], scenes: [], props: [] } });
    io.state.value.nodes = [{ id: 'source', type: 'source-image', data: { filePath: 'D:/media/new.png', label: '新图' } },
      { id: 'consumer', type: 'ai-image', data: { prompt: '@{source:新图}', label: '使用新图' } }];
    io.state.value.dramaAssets = { characters: [card], scenes: [], props: [] };
    const report = await loadAssetUsage([file, { kind: 'file', path: 'D:/unrelated.png', name: '其他' }]);
    expect(io.project).toHaveBeenCalledTimes(1);
    expect(report.locations.find((location) => location.kind === 'creative')?.live).toBe(false);
    expect(report.locations.some((location) => location.nodeId === 'consumer')).toBe(false);
  });
  it('rejects an incomplete project read instead of reporting that deletion has no impact', async () => {
    io.project.mockResolvedValue(undefined);
    await expect(loadAssetUsage(file)).rejects.toThrow('读取不完整');
  });
  it('includes image information associations and live workflow or preset edits', async () => {
    io.project.mockResolvedValue({ id: 'project', name: '项目', nodes: [] });
    io.details.mockResolvedValue([{ id: 'details', assetId: 'owner', fileName: '主图', references: [{ relativePath: 'references/image.png' }] }]);
    io.state.value.workflows = [{ id: 'workflow', name: '草稿工作流', prompt: `@asset{${encodeURIComponent(file.path)}}` }];
    io.state.value.userPresets = [{ id: 'preset', name: '草稿预设', thumbnail: file.path }];
    const report = await loadAssetUsage([file, { kind: 'file', name: '参考图', path: '/base/references/image.png' }]);
    expect(report.locations.map((location) => location.kind)).toEqual(expect.arrayContaining(['image-details', 'workflow', 'preset']));
  });
  it('treats canvas undo history as snapshots rather than generation history records', async () => {
    io.project.mockResolvedValue({ id: 'project', name: '项目', nodes: [] });
    io.state.value.history = [{ nodes: [{ id: 'old', data: { filePath: file.path, label: '旧画布节点' } }], edges: [], groups: [] }];
    const report = await loadAssetUsage(file);
    expect(report.locations.find((location) => location.key === 'undo:0:old')).toMatchObject({ kind: 'history', live: true });
  });
  it('新项目从独立仓储读取画布和共享素材，不把画布 ID 当旧项目读取', async () => {
    const root = { id: 'native-root', name: '新项目', kind: 'standalone', createdAt: 1, updatedAt: 2, epoch: 1,
      dataFolder: 'folder', storageRootRef: 'root', storageBindings: [{ rootRef: 'root' }] };
    const canvas = { id: 'native-canvas', projectId: root.id, episodeId: null, storageRootRef: 'root',
      nodes: [{ id: 'n', data: { relativePath: 'media.png', label: '新画布图' } }], edges: [], groups: [] };
    io.nativeCatalog = [{ dataModel: 'native', project: root, episodes: [], episodeIds: [], canvasIds: [canvas.id] }];
    io.nativeCapture.mockResolvedValue({ changeRevision: 2, aggregate: { project: root, content: { projectId: root.id,
      dramaAssets: { characters: [], scenes: [], props: [] } }, episodes: [], episodeContents: [], canvases: [canvas], canvas } });
    io.project.mockResolvedValue({ id: 'project', name: '项目', nodes: [] });
    const report = await loadAssetUsage({ kind: 'file', path: '/data/native-canvas/media.png', name: '媒体' });
    expect(report.locations).toContainEqual(expect.objectContaining({ kind: 'node', projectId: canvas.id, nodeId: 'n' }));
    expect(io.project).not.toHaveBeenCalledWith(canvas.id);
    expect(io.project).not.toHaveBeenCalledWith(root.id);
  });
  it('已打开分集的正文版本不阻断引用查询，实际元数据版本冲突仍拒绝', async () => {
    const root = { id: 'native-series', name: '新剧集', kind: 'series', createdAt: 1, updatedAt: 2, epoch: 1,
      dataFolder: 'folder', storageRootRef: 'root', storageBindings: [{ rootRef: 'root' }] };
    const episode = { id: 'episode', projectId: root.id, canvasId: 'native-canvas', name: '第一集',
      orderRank: 0, revision: 2, createdAt: 1, updatedAt: 2, epoch: 1, settingsPolicy: { mode: 'inherit', overrides: {} } };
    const nodes = [{ id: 'used', data: { relativePath: 'media.png', label: '分集引用的图' } }];
    const canvas = { id: episode.canvasId, projectId: root.id, episodeId: episode.id, storageRootRef: root.storageRootRef, nodes, edges: [], groups: [] };
    const binding = { projectId: root.id, episodeId: episode.id, canvasId: canvas.id, orderRank: 0, episodeRevision: 2, episodeContentRevision: 4 };
    const view = { id: canvas.id, parentId: root.id, name: episode.name, nativeView: binding };
    io.projects.mockResolvedValue([]);
    io.nativeCatalog = [{ dataModel: 'native', project: root, episodes: [episode], episodeIds: [episode.id], canvasIds: [canvas.id] }];
    io.nativeCapture.mockResolvedValue({ changeRevision: 10, aggregate: { project: root, content: { projectId: root.id },
      episodes: [episode], episodeContents: [{ episodeId: episode.id, storageRootRef: root.storageRootRef, revision: 4 }], canvases: [canvas] } });
    Object.assign(io.state.value, { currentProjectId: canvas.id, projects: [view], nodes });
    const target = { kind: 'file' as const, path: '/data/native-series/media.png', name: '媒体' };

    const report = await loadAssetUsage(target);
    expect(report.locations).toContainEqual(expect.objectContaining({ kind: 'node', projectId: canvas.id, nodeId: 'used', live: true }));
    io.state.value.projects = [{ ...view, nativeView: { ...binding, episodeRevision: 1 } }];
    await expect(loadAssetUsage(target)).rejects.toThrow('读取不完整');
  });
  it('新项目聚合读取失败或扫描期间发生变化时不生成可用于删除的报告', async () => {
    const root = { id: 'native-root', name: '新项目', kind: 'standalone', createdAt: 1, updatedAt: 2, epoch: 1,
      dataFolder: 'folder', storageRootRef: 'root', storageBindings: [{ rootRef: 'root' }] };
    io.nativeCatalog = [{ dataModel: 'native', project: root, episodes: [], episodeIds: [], canvasIds: ['native-canvas'] }];
    io.nativeCapture.mockResolvedValue(null);
    await expect(loadAssetUsage(file)).rejects.toThrow('读取不完整');
    const aggregate = { project: root, content: { projectId: root.id }, episodes: [], episodeContents: [],
      canvases: [{ id: 'native-canvas', projectId: root.id, episodeId: null, storageRootRef: 'root', nodes: [], edges: [], groups: [] }] };
    io.nativeCapture.mockResolvedValueOnce({ changeRevision: 1, aggregate }).mockResolvedValueOnce({ changeRevision: 2, aggregate });
    io.project.mockResolvedValue({ id: 'project', name: '项目', nodes: [] });
    await expect(loadAssetUsage(file)).rejects.toThrow('引用已变化');
  });
  it('已删除画布的历史仍参与引用扫描', async () => {
    const root = { id: 'native-root', name: '剧集', kind: 'series', createdAt: 1, updatedAt: 2, epoch: 1,
      dataFolder: 'folder', storageRootRef: 'root', storageBindings: [{ rootRef: 'root' }] };
    io.nativeCatalog = [{ dataModel: 'native', project: root, episodes: [], episodeIds: [], canvasIds: [] }];
    io.nativeCapture.mockResolvedValue({ changeRevision: 1, aggregate: { project: root, content: { projectId: root.id },
      episodes: [], episodeContents: [], canvases: [] } });
    io.retired.mockResolvedValue(['retired-canvas', 'empty-canvas']);
    const lookup = (_owner: string, canvas: string) => canvas === 'retired-canvas' ? [{ id: 'old-editor', filePath: file.path }] : [];
    io.editorIndex.mockResolvedValue(lookup);
    io.editors.mockImplementation(async (canvas: string, getEditors: typeof lookup) => getEditors(root.id, canvas));
    io.history.mockImplementation(async (id: string) => ({ records: id === 'retired-canvas' ? [{ id: 'old-history',
      nodeId: 'old-node', nodeLabel: '旧历史', filePath: file.path }] : [], hasMore: false }));
    io.project.mockResolvedValue({ id: 'project', name: '项目', nodes: [] });
    const report = await loadAssetUsage(file);
    expect(report.locations).toContainEqual(expect.objectContaining({ kind: 'history', key: 'history:old-history' }));
    expect(report.locations).toContainEqual(expect.objectContaining({ kind: 'video-editor', key: 'video-editor:old-editor', projectId: root.id }));
    expect(io.editorIndex).toHaveBeenCalledTimes(1);
    expect(io.editorIndex).toHaveBeenCalledWith(new Set([root.id]), { signal: undefined });
    expect(io.editors).toHaveBeenCalledWith('retired-canvas', lookup);
    expect(io.editors).toHaveBeenCalledWith('empty-canvas', lookup);
    io.history.mockImplementation(async (id: string) => ({ records: id === 'retired-canvas' ? [{ id: 'old-history',
      nodeId: 'old-node', nodeLabel: '旧历史', prompt: '@{removed-node:引用}' }] : [], hasMore: false }));
    await expect(loadAssetUsage(file)).rejects.toThrow('历史引用无法确认');
  });
});
