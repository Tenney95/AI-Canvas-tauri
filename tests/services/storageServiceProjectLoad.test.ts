/**
 * storageServiceProjectLoad — 回归测试：project loading tolerates asset recovery failures。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {
  getLastActiveProjectId,
  getAssetIndexById,
  getAssetIndexByPath,
  putAssetIndex,
  setLastActiveProjectId,
} from '../../src/services/indexedDbService';
import {
  normalizeProjectMediaNodes,
  restoreProjectRecord,
  serializeProjectRecord,
  type ProjectSaveData,
} from '../../src/services/storageService';
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';
import { nativeMediaInputMaterial } from '../../src/services/ai/nativeMedia/nativeMediaInput';
import {
  normalizeDramaAssetLibrary,
  normalizeDramaVisualAsset,
  syncDramaVisualAssetPrimary,
  type DramaScene,
} from '../../src/types/dramaAssets';
import { captureExchangeSnapshot, materializeExchangeSnapshot } from '../../src/services/projectTransfer/projectExchangeDomain';
import { resolveDramaAssetImageRef } from '../../src/services/dramaAssetPrompt';
import type { ProjectExchangeIdentity, ProjectExchangeState } from '../../src/types/projectExchange';
import type { AssetDirectoryScanResult } from '../../src/services/fs/assetLibrary';
import { createEmptyStoryGraph } from '../../src/services/storyGraphService';
import { mergeDramaExtractIntoLibrary, parseDramaExtractResponse } from '../../src/services/dramaAssetExtract';
import { createNativeProject, readNativeProjectCapture, saveNativeProjectView } from '../../src/services/indexedDb/nativeProjectRepository';
import { registerInlineMediaTests } from './storageServiceProjectLoad/inlineProjectMedia';

const mocks = vi.hoisted(() => ({
  exists: vi.fn(async (_path: string) => true),
  getProjectDataDir: vi.fn(async (_projectId: string): Promise<string | null> => '/project/data'),
  getNativeProjectOwner: vi.fn((_projectId: string): string | undefined => undefined),
  identifyAsset: vi.fn(),
  resolveIndexedAssetPath: vi.fn(async (_assetId: string): Promise<string | null> => null),
  scanDirectoryFiles: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  stat: vi.fn(),
  lstat: vi.fn(),
  readDir: vi.fn(),
  notifyProjectDiskChanged: vi.fn(),
  resolveUniqueDestPath: vi.fn(async (dir: string, name: string) => `${dir}/${name}`),
  nativeSelection: vi.fn(), nativeEpisodeContent: vi.fn(), nativeContent: vi.fn(), invoke: vi.fn(),
  copyFileToProjectData: vi.fn(async (_path: string, _projectId: string, _options?: object): Promise<{ filePath: string; assetUrl: string } | null> => null),
}));

const storedRecords = new Map<string, ProjectSaveData>();

export const projectLoadHarness = {
  async saveProjectToDb(record: ProjectSaveData): Promise<void> {
    storedRecords.set(record.id, structuredClone(record));
  },
  async getProjectById(id: string): Promise<ProjectSaveData | undefined> {
    const item = storedRecords.get(id);
    return item ? structuredClone(item) : undefined;
  },
  async saveProject(record: ProjectSaveData): Promise<string> {
    const persisted = await serializeProjectRecord(record);
    storedRecords.set(persisted.id, structuredClone(persisted));
    return persisted.id;
  },
  async loadProjectData(id: string): Promise<ProjectSaveData | null> {
    const item = storedRecords.get(id);
    if (!item) return null;
    return restoreProjectRecord(structuredClone(item));
  },
};

const { saveProjectToDb, getProjectById, saveProject, loadProjectData } = projectLoadHarness;

vi.mock('@tauri-apps/api/core', async (original) => ({ ...await original<typeof import('@tauri-apps/api/core')>(), invoke: mocks.invoke }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProjectRepository')>(), readNativeProjectSelection: mocks.nativeSelection,
  readNativeEpisodeContent: mocks.nativeEpisodeContent,
  readNativeProjectContent: async (projectId: string) => {
    const custom = await mocks.nativeContent(projectId);
    if (custom !== undefined) return custom;
    const owner = storedRecords.get(projectId);
    if (!owner) return null;
    return { content: { projectId, dramaAssets: structuredClone(owner.dramaAssets), revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } } };
  },
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: mocks.exists, mkdir: mocks.mkdir, writeFile: mocks.writeFile, stat: mocks.stat, lstat: mocks.lstat, readDir: mocks.readDir,
}));
vi.mock('../../src/services/fs/core', () => ({
  isTauriEnv: () => true,
  getConvertFileSrc: async () => (path: string) => `asset://localhost${path}`,
  getFileCategory: () => 'image',
  CATEGORY_EXTENSIONS: { image: ['.png'] },
  buildNodeFileName: (label: string | undefined, ext: string, fallback: string) => `${label || fallback}${ext}`,
  getAssetUrlFromPath: vi.fn(async (path: string) => `asset://localhost${path}`),
  getProjectDataDir: mocks.getProjectDataDir,
  getNativeProjectOwner: mocks.getNativeProjectOwner,
  getMimeType: (extension: string) => extension === 'png' ? 'image/png' : 'application/octet-stream',
  joinPath: (...parts: string[]) => parts.join('/'),
  notifyProjectDiskChanged: mocks.notifyProjectDiskChanged,
  resolveUniqueDestPath: mocks.resolveUniqueDestPath,
  stripVerbatimPrefix: (path: string) => path,
}));
vi.mock('../../src/services/fs/assetLibrary', () => ({
  scanDirectoryFiles: mocks.scanDirectoryFiles,
}));
vi.mock('../../src/services/fileService', () => ({
  copyFileToProjectData: mocks.copyFileToProjectData,
  tryReadImageDimensions: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/fs/assetIndex', async (original) => ({
  identifyAsset: mocks.identifyAsset,
  resolveIndexedAssetPath: mocks.resolveIndexedAssetPath,
  getRelativeAssetPath: (await original<typeof import('../../src/services/fs/assetIndex')>()).getRelativeAssetPath,
}));

function scanResult(overrides: Partial<AssetDirectoryScanResult> = {}): AssetDirectoryScanResult {
  return { files: [], folders: [], truncated: false, complete: true, failedDirectories: 0, failedFiles: 0, ...overrides };
}

describe('故事图正式资料的保存与加载', () => {
  it('保存加载保留 TXT 稿件引用，只留可移植字段而不回写本机路径', async () => {
    mocks.getProjectDataDir.mockResolvedValue(null);
    const record: ProjectSaveData = { id: `manuscript-storage-${Date.now()}`, name: '第一集', parentId: 'series',
      createdAt: 1, updatedAt: 2, nodes: [], edges: [], episodeScript: '本集正文', episodeScriptFile: {
        fileName: '旧名称.txt', relativePath: 'imports/op/第一集.txt', digest: 'A'.repeat(64), sourceName: '第一集.txt',
        ...{ filePath: 'C:/private/第一集.txt', token: 'fixture-private' },
      } };
    await saveProject(record);
    const reference = { fileName: '第一集.txt', relativePath: 'imports/op/第一集.txt', digest: 'a'.repeat(64), sourceName: '第一集.txt' };
    expect((await getProjectById(record.id))?.episodeScriptFile).toEqual(reference);
    expect((await loadProjectData(record.id))?.episodeScriptFile).toEqual(reference);
    expect(record.episodeScriptFile).toHaveProperty('filePath');
  });

  it('无媒体目录的项目也保留正式图，运行态图字段在落盘前拒绝', async () => {
    mocks.getProjectDataDir.mockResolvedValue(null);
    const graph = { ...createEmptyStoryGraph('graph'), revision: 4 };
    const record: ProjectSaveData = { id: `story-storage-${Date.now()}`, name: '故事图', createdAt: 1, updatedAt: 2,
      nodes: [], edges: [], series: { script: '原文', storyGraph: graph } };
    await saveProject(record);
    expect((await loadProjectData(record.id))?.series?.storyGraph).toEqual(graph);
    const invalid = { ...record, id: `${record.id}-bad`, series: { storyGraph: { ...graph, candidates: [] } } };
    await expect(saveProject(invalid)).rejects.toThrow();
    expect(await getProjectById(`${record.id}-bad`)).toBeUndefined();
  });
});

export type ProjectLoadMocks = typeof mocks;

describe('project loading tolerates asset recovery failures', () => {
  beforeEach(() => {
    mocks.getNativeProjectOwner.mockReturnValue(undefined);
    mocks.exists.mockResolvedValue(true);
    mocks.getProjectDataDir.mockResolvedValue('/project/data');
    mocks.identifyAsset.mockRejectedValue(new Error('asset index unavailable'));
    mocks.resolveIndexedAssetPath.mockReset().mockResolvedValue(null);
    mocks.scanDirectoryFiles.mockReset().mockRejectedValue(new Error('directory scan unavailable'));
    mocks.resolveUniqueDestPath.mockImplementation(async (dir: string, name: string) => `${dir}/${name}`);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.stat.mockReset();
    mocks.lstat.mockReset();
    mocks.readDir.mockReset();
    mocks.nativeSelection.mockReset(); mocks.nativeEpisodeContent.mockReset(); mocks.nativeContent.mockReset(); mocks.invoke.mockReset();
    storedRecords.clear();
    mocks.copyFileToProjectData.mockReset().mockResolvedValue(null);
  });

  it.each([
    { label: '未关联参考包', refmods: undefined },
    { label: '已关联参考包', refmods: [{ serverId: 'comfy-server', endpointFingerprint: 'a'.repeat(64),
      loaderType: 'minimax-h3' as const, fileName: '人物/沈砚.refmod', strength: 0.8 }] },
  ])('新提取人物序列化后可原子保存到新项目，保留参考包且不改变输入（$label）', async ({ refmods }) => {
    const factory = new IDBFactory();
    const initial = await createNativeProject({ name: '人物保存',
      projectId: 'p2-11111111-1111-4111-8111-111111111111', canvasId: 'c2-22222222-2222-4222-8222-222222222222' }, { factory });
    mocks.getNativeProjectOwner.mockReturnValue(initial.project.id);
    const extracted = mergeDramaExtractIntoLibrary({ version: 2, characters: [], scenes: [], props: [] },
      parseDramaExtractResponse(JSON.stringify({ kind: 'character', items: [{ name: '沈砚', identity: '侦探' }] })));
    expect(extracted.characters[0].refmods).toBeUndefined();
    const library = { ...extracted, characters: extracted.characters.map((character) => (
      refmods === undefined ? character : { ...character, refmods }
    )) };
    const record: ProjectSaveData = { id: initial.canvas!.id, name: '人物保存', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'text', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', prompt: '保留画布内容' } }],
      edges: [], groups: [], dramaAssets: library };
    const before = structuredClone(record);

    const serialized = await serializeProjectRecord(record);
    const persistedCharacter = serialized.dramaAssets!.characters[0];
    expect(persistedCharacter.refmods).toEqual(refmods ?? []);
    if (refmods !== undefined) expect(persistedCharacter.refmods).toBe(refmods);
    expect(record).toEqual(before);
    const saved = await saveNativeProjectView({ projectId: initial.project.id, expectedProjectEpoch: initial.project.epoch,
      canvasId: initial.canvas!.id, episodeId: null, expectedCanvasEpoch: initial.canvas!.epoch,
      expectedCanvasRevision: initial.canvas!.revision, document: { nodes: serialized.nodes as unknown[], edges: serialized.edges as unknown[], groups: (serialized.groups ?? []) as unknown[] },
      shared: { expectedRevisions: { assets: 0 }, patch: { dramaAssets: serialized.dramaAssets } } }, { factory });

    const loaded = await readNativeProjectCapture(initial.project.id, { factory });
    expect(saved.canvas.revision).toBe(1);
    expect(loaded?.aggregate.content.dramaAssets).toEqual(serialized.dramaAssets);
    expect(loaded?.aggregate.content.dramaAssets?.characters[0]).toMatchObject({ name: '沈砚', identity: '侦探', refmods: refmods ?? [] });
    expect(loaded?.aggregate.canvases[0].nodes).toEqual(serialized.nodes);
    expect(record).toEqual(before);
  });

  it('人物已有参考包字段畸形时仍拒绝新项目保存，画布和共享资料均不部分提交', async () => {
    const factory = new IDBFactory();
    const initial = await createNativeProject({ name: '拒绝有损清洗',
      projectId: 'p2-11111111-1111-4111-8111-111111111111', canvasId: 'c2-22222222-2222-4222-8222-222222222222' }, { factory });
    mocks.getNativeProjectOwner.mockReturnValue(initial.project.id);
    const before = await readNativeProjectCapture(initial.project.id, { factory });
    const extracted = mergeDramaExtractIntoLibrary({ version: 2, characters: [], scenes: [], props: [] },
      parseDramaExtractResponse(JSON.stringify({ kind: 'character', items: [{ name: '沈砚', identity: '侦探' }] })));
    for (const refmods of [null, [{ fileName: '../invalid.refmod' }]]) {
      const library = { ...extracted, characters: extracted.characters.map((character) => ({ ...character,
        refmods: refmods as unknown as typeof character.refmods })) };
      const serialized = await serializeProjectRecord({ id: initial.canvas!.id, name: '拒绝有损清洗', createdAt: 1, updatedAt: 2,
        nodes: [{ id: 'unsaved', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', prompt: '不应部分提交' } }],
        edges: [], groups: [], dramaAssets: library });
      expect(serialized.dramaAssets!.characters[0].refmods).toBe(refmods);
      await expect(saveNativeProjectView({ projectId: initial.project.id, expectedProjectEpoch: initial.project.epoch,
        canvasId: initial.canvas!.id, episodeId: null, expectedCanvasEpoch: initial.canvas!.epoch,
        expectedCanvasRevision: initial.canvas!.revision, document: { nodes: serialized.nodes as unknown[], edges: serialized.edges as unknown[], groups: (serialized.groups ?? []) as unknown[] },
        shared: { expectedRevisions: { assets: 0 }, patch: { dramaAssets: serialized.dramaAssets } } }, { factory }))
        .rejects.toThrow('invalid-drama-assets');
      expect(await readNativeProjectCapture(initial.project.id, { factory })).toEqual(before);
    }
  });

  it.each([
    { fileState: 'present', label: '图片存在时可保存并重开' },
    { fileState: 'missing', label: '图片缺失时回滚整次保存' },
    { fileState: 'removed', label: '图片在索引期间移除时回滚整次保存' },
  ])('项目角色的图片索引不可用时，$label', async ({ fileState }) => {
    const factory = new IDBFactory();
    const initial = await createNativeProject({ name: '导入后的项目',
      projectId: 'p2-11111111-1111-4111-8111-111111111111', canvasId: 'c2-22222222-2222-4222-8222-222222222222' }, { factory });
    const canvas = initial.canvas!;
    const previous = await readNativeProjectCapture(initial.project.id, { factory });
    mocks.getNativeProjectOwner.mockReturnValue(initial.project.id);
    mocks.getProjectDataDir.mockResolvedValue('C:/项目');
    mocks.exists.mockResolvedValue(fileState === 'present');
    if (fileState === 'removed') mocks.exists.mockResolvedValueOnce(true);
    const relativePath = 'imports/package-root-0/参考图.png';
    const filePath = `C:/项目/${relativePath}`;
    const imageUrl = `http://asset.localhost/${encodeURIComponent(filePath)}`;
    const characterId = 'new-character';
    const library = normalizeDramaAssetLibrary({ characters: [{
      id: characterId, kind: 'character', name: '角色/别名', identity: '角色身份', voiceNotes: '保留原有音色',
      imageUrl, referenceImages: [{ id: 'ref', kind: 'primary', imageUrl, filePath, prompt: '保留图片提示词',
        createdAt: 1, updatedAt: 1 }], createdAt: 1, updatedAt: 1,
    }] });
    const record: ProjectSaveData = { id: canvas.id, name: '导入后的项目', createdAt: 1, updatedAt: 2,
      nodes: [], edges: [], groups: [], dramaAssets: library };
    const draft = structuredClone(library);
    const serialized = await serializeProjectRecord(record);
    const save = saveNativeProjectView({ projectId: initial.project.id, expectedProjectEpoch: initial.project.epoch,
      canvasId: canvas.id, episodeId: null, expectedCanvasEpoch: canvas.epoch,
      expectedCanvasRevision: canvas.revision, document: { nodes: [], edges: [], groups: [] },
      shared: { expectedRevisions: { assets: 0 }, patch: { dramaAssets: serialized.dramaAssets } } }, { factory });

    if (fileState !== 'present') {
      await expect(save).rejects.toThrow('non-portable-canvas-reference');
      expect(await readNativeProjectCapture(initial.project.id, { factory })).toEqual(previous);
    } else {
      await expect(save).resolves.toBeDefined();
      expect(mocks.identifyAsset).toHaveBeenCalled();
      const stored = (await readNativeProjectCapture(initial.project.id, { factory }))!.aggregate.content.dramaAssets;
      expect(stored?.characters[0]).toMatchObject({ id: characterId, name: '角色/别名', voiceNotes: '保留原有音色',
        imageUrl: relativePath, referenceImages: [{ id: 'ref', relativePath, imageUrl: relativePath, prompt: '保留图片提示词' }] });
      expect(stored?.characters[0].referenceImages?.[0]).not.toHaveProperty('filePath');
      const reopened = await restoreProjectRecord({ ...record, dramaAssets: stored });
      expect(reopened.dramaAssets?.characters[0].referenceImages?.[0]).toMatchObject({ relativePath, filePath });
    }
    expect(library).toEqual(draft);
  });

  it('新结构将本地展示地址保存为相对素材引用并恢复同一画布的地址', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'n1', type: 'ai-image', data: { type: 'ai-image', assetId: 'asset-1', relativePath: 'image.png',
        filePath: '/project/data/image.png', imageUrl: 'asset://localhost/project/data/image.png', output: 'asset://localhost/project/data/image.png' } }] };
    const persisted = await serializeProjectRecord(record);
    expect(persisted.nodes).toMatchObject([{ data: { assetId: 'asset-1', relativePath: 'image.png', imageUrl: 'image.png', output: 'image.png' } }]);
    expect((persisted.nodes as Array<{ data: object }>)[0].data).not.toHaveProperty('filePath');
    const restored = await restoreProjectRecord(persisted);
    expect(restored.nodes).toMatchObject([{ data: { filePath: '/project/data/image.png',
      imageUrl: 'asset://localhost/project/data/image.png', output: 'asset://localhost/project/data/image.png' } }]);
  });

  it.each(['/home/user/project', '/Volumes/CaseSensitive/project'])('POSIX 根 %s 不将大小写不同的外部目录误判为项目内', async (root) => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.getProjectDataDir.mockResolvedValue(root);
    const source = `${root.replace(/project$/, 'Project')}/image.png`;
    const copied = `${root}/imports/copied.png`;
    mocks.copyFileToProjectData.mockResolvedValue({ filePath: copied, assetUrl: `asset://localhost${copied}` });
    mocks.identifyAsset.mockResolvedValue({ assetId: 'asset-copied', relativePath: 'imports/copied.png' });
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'image', data: { type: 'ai-image', filePath: source, imageUrl: `asset://localhost${source}` } }] };

    const persisted = await serializeProjectRecord(record);

    expect(mocks.copyFileToProjectData).toHaveBeenCalledWith(source, record.id, {
      throwOnError: true, redactErrors: true, reuseExistingProjectFile: true, deduplicateByContent: true,
    });
    expect(persisted.nodes).toMatchObject([{ data: { assetId: 'asset-copied', relativePath: 'imports/copied.png', imageUrl: 'imports/copied.png' } }]);
    expect((persisted.nodes as Array<{ data: object }>)[0].data).not.toHaveProperty('filePath');
    expect(record.nodes).toMatchObject([{ data: { filePath: source } }]);
  });

  it('复制回执指向大小写不同的项目外目录时仍拒绝保存', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.copyFileToProjectData.mockResolvedValue({ filePath: '/project/DATA/copied.png', assetUrl: 'asset://localhost/project/DATA/copied.png' });
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'image', data: { type: 'ai-image', filePath: '/external/image.png' } }] };
    await expect(serializeProjectRecord(record)).rejects.toThrow('复制的素材不属于新项目');
  });

  it('Windows 盘符路径仍忽略大小写并沿用已有素材，不重复复制', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.getProjectDataDir.mockResolvedValue('C:/Project/Data');
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'image', data: { type: 'ai-image', filePath: 'c:/project/data/image.png', assetId: 'asset-existing',
        relativePath: 'image.png', imageUrl: 'asset://localhost/c:/project/data/image.png' } }] };
    const persisted = await serializeProjectRecord(record);
    expect(persisted.nodes).toMatchObject([{ data: { assetId: 'asset-existing', relativePath: 'image.png', imageUrl: 'image.png' } }]);
    expect(mocks.copyFileToProjectData).not.toHaveBeenCalled();
  });

  it('生成前补齐已显示导入图片的身份，保存恢复后v3参考素材摘要保持一致且不扫描整库', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.identifyAsset.mockResolvedValue({ assetId: 'asset-import', relativePath: 'image.png' });
    mocks.scanDirectoryFiles.mockClear();
    const source: Node<BaseNodeData> = { id: 'source', type: 'ai-image', position: { x: 0, y: 0 }, data: {
      type: 'ai-image', label: '外部图片', role: 'source', status: 'success',
      filePath: '/project/data/image.png', imageUrl: 'asset://localhost/project/data/image.png',
      output: 'asset://localhost/project/data/image.png',
      mattingMask: 'asset://localhost/project/data/mask.png',
    } };
    const target: Node<BaseNodeData> = { id: 'target', type: 'ai-image', position: { x: 500, y: 0 }, data: {
      type: 'ai-image', label: '图生图', prompt: '@{source:外部图片} 保留人物',
    } };
    const nodes = await normalizeProjectMediaNodes('native-canvas', [source, target]);
    expect(nodes[0].data).toMatchObject({ assetId: 'asset-import', relativePath: 'image.png',
      filePath: source.data.filePath, imageUrl: source.data.imageUrl, output: source.data.output, status: 'success' });
    expect(nodes[0].data.mattingMask).toBe(source.data.mattingMask);
    expect(nodes[0].data.mattingMask).not.toBe(nodes[0].data.imageUrl);
    expect(source.data.assetId).toBeUndefined();
    const edges = [{ id: 'edge', source: source.id, target: target.id }];
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, nodes, edges };
    const restored = await restoreProjectRecord(await serializeProjectRecord(record));
    const state = { currentProjectId: record.id, projects: [{ id: record.id, name: record.name, createdAt: 1, updatedAt: 2 }],
      config: { theme: 'dark' as const, providers: {} }, customStyles: [], nodes, edges };
    expect(nativeMediaInputMaterial(nodes[1], { ...state, nodes: restored.nodes as Node<BaseNodeData>[] }, 'media-input-v3'))
      .toBe(nativeMediaInputMaterial(nodes[1], state, 'media-input-v3'));
    expect(mocks.scanDirectoryFiles).not.toHaveBeenCalled();
  });

  it('本轮媒体规范化遇到缺失素材也不触发项目目录扫描', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.exists.mockResolvedValue(false); mocks.scanDirectoryFiles.mockClear();
    const source: Node<BaseNodeData> = { id: 'source', type: 'ai-image', position: { x: 0, y: 0 }, data: {
      type: 'ai-image', label: '丢失图片', assetId: 'asset-missing', relativePath: 'missing.png', imageUrl: 'missing.png',
    } };
    const normalized = await normalizeProjectMediaNodes('native-canvas', [source]);
    expect(normalized[0].data.assetId).toBe('asset-missing');
    expect(normalized[0].data.imageUrl).toBeUndefined();
    expect(mocks.scanDirectoryFiles).not.toHaveBeenCalled();
  });

  it('新结构素材缺失时不把相对路径当网络地址，仍保留身份供文件恢复', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.exists.mockResolvedValue(false);
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'n1', type: 'ai-image', data: { type: 'ai-image', assetId: 'asset-1', relativePath: 'image.png',
        imageUrl: 'image.png', output: 'image.png' } }] };
    const restored = await restoreProjectRecord(record);
    expect(restored.nodes).toMatchObject([{ data: { assetId: 'asset-1', relativePath: 'image.png', imageUrl: undefined, output: undefined } }]);
    const saved = await serializeProjectRecord(restored);
    expect(saved.nodes).toMatchObject([{ data: { assetId: 'asset-1', relativePath: 'image.png', output: 'image.png' } }]);
  });

  it('已交付摘要产物在普通fs.exists失败时从明确主根和子根恢复全部媒体展示，一次加载内去重SHA读取', async () => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111', canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-11111111-1111-4111-8111-111111111111', child = 'r2-33333333-3333-4333-8333-333333333333';
    const operationId = '44444444-4444-4444-8444-444444444444';
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.exists.mockReset().mockRejectedValue(new Error('ordinary fs permission unavailable'));
    mocks.identifyAsset.mockClear(); mocks.resolveIndexedAssetPath.mockClear();
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary, storageBindings: [{ rootRef: primary }, { rootRef: child }] },
      canvas: { id: canvasId, storageRootRef: primary } });
    mocks.invoke.mockImplementation(async (command: string, input: { rootRef?: string; selectedPaths?: string[]; assetsDir?: string }) => {
      if (command === 'resolve_native_project_media_subroot') return `/project/data/roots/${input.rootRef}`;
      if (command === 'inspect_project_archive_assets') return input.selectedPaths!.map((path) => ({ path, bytes: 10, sha256: /[a-f0-9]{64}/.exec(path)![0] }));
      throw new Error(`unexpected native fixture command: ${command}`);
    });
    const types = ['ai-image', 'ai-animation', 'ai-panorama', 'source-image', 'ai-video', 'source-video', 'ai-audio', 'source-audio'] as const;
    const nodes = types.map((type, ordinal) => {
      const image = type.includes('image') || type === 'ai-animation' || type === 'ai-panorama';
      const category = image ? 'image' : type.includes('video') ? 'video' : 'audio';
      const sha256 = category === 'image' ? 'a'.repeat(64) : category === 'video' ? 'b'.repeat(64) : 'c'.repeat(64);
      const relativePath = category === 'image' ? `imports/retained-${sha256}/${sha256}.png` : `media/${sha256}.${category === 'video' ? 'mp4' : 'wav'}`;
      return { id: `result-${ordinal}`, type, data: { label: type, type, status: 'success', relativePath, artifactId: `native-media-${operationId}${ordinal ? `-${ordinal}` : ''}`,
        storageRootRef: ordinal === 3 ? child : primary, imageUrl: undefined, videoUrl: undefined, audioUrl: undefined, output: relativePath } };
    });
    const restored = await restoreProjectRecord({ id: canvasId, name: '原画布', createdAt: 1, updatedAt: 1, nodes, edges: [] });
    for (const [ordinal, node] of (restored.nodes as typeof nodes).entries()) {
      const root = ordinal === 3 ? `/project/data/roots/${child}` : '/project/data';
      const mediaKey = types[ordinal].includes('audio') ? 'audioUrl' : types[ordinal].includes('video') ? 'videoUrl' : 'imageUrl';
      expect(node.data).toMatchObject({ relativePath: nodes[ordinal].data.relativePath,
        [mediaKey]: `asset://localhost${root}/${nodes[ordinal].data.relativePath}`, output: `asset://localhost${root}/${nodes[ordinal].data.relativePath}` });
    }
    expect(mocks.nativeSelection).toHaveBeenCalledOnce();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'inspect_project_archive_assets')).toHaveLength(4);
    expect(mocks.invoke).toHaveBeenCalledWith('resolve_native_project_media_subroot', { projectId: owner, rootRef: child, create: false });
    expect(mocks.identifyAsset).not.toHaveBeenCalled(); expect(mocks.resolveIndexedAssetPath).not.toHaveBeenCalled();
    const persisted = await serializeProjectRecord(restored);
    for (const [ordinal, node] of (persisted.nodes as typeof nodes).entries()) {
      const mediaKey = types[ordinal].includes('audio') ? 'audioUrl' : types[ordinal].includes('video') ? 'videoUrl' : 'imageUrl';
      expect(node.data).toMatchObject({ relativePath: nodes[ordinal].data.relativePath, storageRootRef: nodes[ordinal].data.storageRootRef,
        [mediaKey]: nodes[ordinal].data.relativePath, output: nodes[ordinal].data.relativePath });
      expect(node.data).not.toHaveProperty('filePath');
    }
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
  });

  it.each(['sha', 'root'] as const)('已交付摘要产物%s失配时保留身份且不借索引或主根同名文件复活展示', async (failure) => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111', canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-11111111-1111-4111-8111-111111111111', other = 'r2-33333333-3333-4333-8333-333333333333';
    const relativePath = `media/${'a'.repeat(64)}.png`;
    mocks.getNativeProjectOwner.mockReturnValue(owner); mocks.exists.mockReset().mockResolvedValue(true);
    mocks.resolveIndexedAssetPath.mockReset().mockResolvedValue(`/project/data/${relativePath}`);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary, storageBindings: [{ rootRef: primary }] }, canvas: { id: canvasId, storageRootRef: primary } });
    mocks.invoke.mockResolvedValue([{ path: relativePath, bytes: 10, sha256: 'b'.repeat(64) }]);
    const restored = await restoreProjectRecord({ id: canvasId, name: '原画布', createdAt: 1, updatedAt: 1, edges: [],
      nodes: [{ id: 'result', type: 'ai-image', data: { label: '图片', type: 'ai-image', status: 'success', assetId: 'unrelated-asset',
        artifactId: 'native-media-44444444-4444-4444-8444-444444444444', relativePath, storageRootRef: failure === 'root' ? other : primary,
        imageUrl: relativePath, output: relativePath } }] });
    expect(restored.nodes).toMatchObject([{ data: { relativePath, assetId: 'unrelated-asset', imageUrl: undefined, output: undefined } }]);
    expect(mocks.resolveIndexedAssetPath).not.toHaveBeenCalled();
    if (failure === 'root') expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['E01-01｜台灯下.mp4', 'ai-video', 'videoUrl', 'nativeRootVideo'],
    ['imports/package-root-0/E01-01｜台灯下.mp4', 'ai-video', 'videoUrl', 'nativeRootVideo'],
    ['傻狍子.png', 'ai-image', 'imageUrl', 'nativeRootImage'],
    ['imports/package-root-0/傻狍子.png', 'ai-image', 'imageUrl', 'nativeRootImage'],
  ] as const)(
    '重新打开 %s 时先核验绑定摘要，损坏文件不会按同名索引恢复', async (relativePath, type, mediaKey, proofKey) => {
      const owner = 'p2-11111111-1111-4111-8111-111111111111', canvasId = 'c2-22222222-2222-4222-8222-222222222222';
      const root = 'r2-11111111-1111-4111-8111-111111111111', bytes = 10, sha256 = 'a'.repeat(64);
      mocks.getNativeProjectOwner.mockReturnValue(owner);
      mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: root, storageBindings: [{ rootRef: root }] },
        canvas: { id: canvasId, storageRootRef: root } });
      const project: ProjectSaveData = { id: canvasId, name: '原画布', createdAt: 1, updatedAt: 1, edges: [],
        nodes: [{ id: 'result', type, data: { label: '镜头', type, status: 'success',
          artifactId: 'native-media-44444444-4444-4444-8444-444444444444', relativePath, storageRootRef: root,
          [mediaKey]: relativePath, [proofKey]: { bytes, sha256 } } }] };
      mocks.invoke.mockResolvedValue([{ path: relativePath, bytes, sha256 }]);
      expect((await restoreProjectRecord(project)).nodes).toMatchObject([{ data: {
        filePath: `/project/data/${relativePath}`, [proofKey]: { bytes, sha256 },
      } }]);
      mocks.invoke.mockResolvedValue([{ path: relativePath, bytes, sha256: 'b'.repeat(64) }]);
      expect((await restoreProjectRecord(project)).nodes).toMatchObject([{ data: {
        relativePath, filePath: undefined, [mediaKey]: undefined, [proofKey]: { bytes, sha256 },
      } }]);
      expect(mocks.resolveIndexedAssetPath).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('重新打开外部改名的根目录原图，重复摘要时保留旧引用（%s）', async (ambiguous) => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111', canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const storageRootRef = 'r2-11111111-1111-4111-8111-111111111111';
    const relativePath = '生成图像.png', renamed = '傻狍子.png', proof = { bytes: 10, sha256: 'a'.repeat(64) };
    const names = ambiguous ? [renamed, '另一个候选.png'] : [renamed, '同字节数的另一张图.png'];
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef, storageBindings: [{ rootRef: storageRootRef }] },
      canvas: { id: canvasId, storageRootRef } });
    mocks.exists.mockImplementation(async (path) => !path.endsWith(relativePath));
    mocks.readDir.mockResolvedValue([...names.map((name) => ({ name, isFile: true, isSymlink: false })),
      { name: 'imports', isFile: false, isDirectory: true, isSymlink: false }]);
    mocks.lstat.mockResolvedValue({ isFile: true, isSymlink: false, size: proof.bytes });
    mocks.invoke.mockImplementation(async (_command: string, input: { selectedPaths: string[] }) => input.selectedPaths
      .filter((path) => names.includes(path))
      .map((path) => ({ path, bytes: proof.bytes, sha256: path === renamed || ambiguous ? proof.sha256 : 'b'.repeat(64) })));
    const project: ProjectSaveData = { id: canvasId, name: '原画布', createdAt: 1, updatedAt: 1, edges: [],
      nodes: [{ id: 'result', type: 'ai-image', data: { label: '生成图像', type: 'ai-image',
        artifactId: 'native-media-44444444-4444-4444-8444-444444444444', relativePath, storageRootRef,
        imageUrl: relativePath, output: relativePath, nativeRootImage: proof } }] };
    const restored = await restoreProjectRecord(project);
    if (ambiguous) {
      expect(restored.nodes).toMatchObject([{ data: { relativePath, filePath: undefined, imageUrl: undefined } }]);
    } else {
      const url = `asset://localhost/project/data/${renamed}`;
      expect(restored.nodes).toMatchObject([{ data: { relativePath: renamed, fileName: renamed, label: '傻狍子',
        filePath: `/project/data/${renamed}`, imageUrl: url, output: url, nativeRootImage: proof } }]);
      expect((await serializeProjectRecord(restored)).nodes).toMatchObject([{ data: { relativePath: renamed, imageUrl: renamed } }]);
    }
    expect(mocks.invoke).toHaveBeenCalledWith('inspect_project_archive_assets', { assetsDir: '/project/data', selectedPaths: names });
    expect(mocks.scanDirectoryFiles).not.toHaveBeenCalled();
  });

  it('新结构风格参考图仅用模型允许的字段持久化，并恢复可用文件', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.identifyAsset.mockResolvedValue({ assetId: 'style-asset', relativePath: 'style.png' });
    const record: ProjectSaveData = { id: 'native-canvas', name: '画布', createdAt: 1, updatedAt: 2, edges: [], nodes: [],
      settings: { visualStyle: { styleReference: { filePath: '/project/data/style.png', imageUrl: 'asset://localhost/project/data/style.png',
        fileName: 'style.png', enabled: true } } } };
    const persisted = await serializeProjectRecord(record);
    expect(persisted.settings?.visualStyle?.styleReference).toEqual({ filePath: 'style.png', imageUrl: 'style.png',
      fileName: 'style.png', enabled: true });
    const restored = await restoreProjectRecord(persisted);
    expect(restored.settings?.visualStyle?.styleReference).toEqual({ filePath: '/project/data/style.png',
      imageUrl: 'asset://localhost/project/data/style.png', fileName: 'style.png', enabled: true });
  });

  it('项目源文件索引不可用时，重开的风格参考图仍可保存', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    const relativePath = 'imports/package-root-0/style.png';
    const styleReference = { filePath: relativePath, imageUrl: relativePath, fileName: 'style.png', enabled: true };
    const record: ProjectSaveData = { id: 'native-canvas', name: '导入的风格', createdAt: 1, updatedAt: 2,
      edges: [], nodes: [], settings: { visualStyle: { styleReference } } };

    const restored = await restoreProjectRecord(record);
    expect(restored.settings?.visualStyle?.styleReference).toMatchObject({
      filePath: '/project/data/' + relativePath, imageUrl: 'asset://localhost/project/data/' + relativePath,
    });
    const saved = await serializeProjectRecord(restored);
    expect(saved.settings?.visualStyle?.styleReference).toEqual(styleReference);
  });

  it.each([true, false])('分集风格图按正文子根重开和保存（图片存在：%s）', async (available) => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111';
    const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-11111111-1111-4111-8111-111111111111';
    const child = 'r2-33333333-3333-4333-8333-333333333333';
    const relativePath = 'imports/package-root/style.png';
    const styleReference = { filePath: relativePath, imageUrl: relativePath, fileName: 'style.png', enabled: true };
    const scopedPath = '/project/data/roots/' + child + '/' + relativePath;
    const primaryPath = '/project/data/' + relativePath;
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary,
      storageBindings: [primary, child].map((rootRef) => ({ rootRef })) }, canvas: { id: canvasId, storageRootRef: primary },
      episode: { id: 'episode', settingsPolicy: { mode: 'inherit', overrides: {
        visualStyle: { styleReference: { op: 'set', value: styleReference } },
      } } } });
    mocks.nativeEpisodeContent.mockResolvedValue({ content: { storageRootRef: child } });
    mocks.invoke.mockResolvedValue('/project/data/roots/' + child);
    mocks.exists.mockImplementation(async (path) => path === primaryPath || (available && path === scopedPath));
    const record: ProjectSaveData = { id: canvasId, name: '导入的分集风格', createdAt: 1, updatedAt: 2,
      edges: [], nodes: [], settings: { visualStyle: { styleReference } } };

    const restored = await restoreProjectRecord(record);
    expect(restored.settings?.visualStyle?.styleReference).toMatchObject({
      filePath: available ? scopedPath : relativePath, imageUrl: available ? 'asset://localhost' + scopedPath : undefined,
    });
    const saved = await serializeProjectRecord(restored);
    expect(saved.settings?.visualStyle?.styleReference).toEqual({
      ...styleReference, imageUrl: available ? relativePath : undefined,
    });
    expect(mocks.exists).not.toHaveBeenCalledWith(primaryPath);
  });

  it.each(['节点', '场景和道具'] as const)('项目源文件索引不可用时，重开的%s素材仍可落入原生仓储', async (kind) => {
    const factory = new IDBFactory();
    const initial = await createNativeProject({ name: '导入的素材', projectId: 'p2-11111111-1111-4111-8111-111111111111',
      canvasId: 'c2-22222222-2222-4222-8222-222222222222' }, { factory });
    const canvas = initial.canvas!;
    mocks.getNativeProjectOwner.mockReturnValue(initial.project.id);
    mocks.nativeSelection.mockResolvedValue({ project: initial.project, canvas });
    const prefix = 'imports/package-root-0/';
    const reference = (filename: string) => ({ relativePath: prefix + filename, url: prefix + filename });
    const base = { name: '参考图资产', key: 'asset', summary: '', visualNotes: '', importance: 'supporting', confirmed: true,
      source: 'manual', createdAt: 1, updatedAt: 1 };
    const imageAsset = (id: string, kind: 'scene' | 'prop') => ({ ...base, id, kind, referenceImages: [{
      id: id + '-reference', relativePath: prefix + id + '.png', imageUrl: prefix + id + '.png', createdAt: 1, updatedAt: 1,
    }] });
    const record: ProjectSaveData = { id: canvas.id, name: '导入的素材', createdAt: 1, updatedAt: 2, edges: [], groups: [],
      nodes: kind === '节点' ? [{ id: 'image', type: 'ai-image', position: { x: 0, y: 0 }, data: {
        type: 'ai-image', relativePath: prefix + 'image.png', imageUrl: prefix + 'image.png',
        storyboardOverrides: [reference('override.png')],
        shotlistRows: [{ id: 'shot-1', frame: { ...reference('shot.png'), kind: 'image' }, video: { ...reference('shot.mp4'), kind: 'video' } }],
        videoReferences: [{ ...reference('video.png'), id: 'voice', kind: 'frame', role: 'reference' }],
        runninghubOutputs: [{ ...reference('rh.png'), kind: 'image' }],
        workflowApiOutputs: [{ ...reference('wf.png'), kind: 'image' }],
      } }] : [],
      dramaAssets: kind === '场景和道具' ? normalizeDramaAssetLibrary({ scenes: [imageAsset('scene', 'scene')],
        props: [imageAsset('prop', 'prop')] }) : undefined };

    const restored = await restoreProjectRecord(record);
    const saved = await serializeProjectRecord(restored);
    await saveNativeProjectView({ projectId: initial.project.id, expectedProjectEpoch: initial.project.epoch,
      canvasId: canvas.id, episodeId: null, expectedCanvasEpoch: canvas.epoch, expectedCanvasRevision: canvas.revision,
      document: { nodes: saved.nodes as unknown[], edges: [], groups: [] },
      ...(kind === '场景和道具' ? { shared: { expectedRevisions: { assets: 0 }, patch: { dramaAssets: saved.dramaAssets } } } : {}),
    }, { factory });

    const captured = (await readNativeProjectCapture(initial.project.id, { factory }))!.aggregate;
    if (kind === '节点') {
      expect(captured.canvases[0].nodes).toMatchObject([{ data: { relativePath: prefix + 'image.png', imageUrl: prefix + 'image.png',
        storyboardOverrides: [reference('override.png')],
        shotlistRows: [{ frame: reference('shot.png'), video: reference('shot.mp4') }],
        videoReferences: [reference('video.png')], runninghubOutputs: [reference('rh.png')], workflowApiOutputs: [reference('wf.png')],
      } }]);
    } else {
      expect(captured.content.dramaAssets?.scenes[0]).toMatchObject({ relativePath: prefix + 'scene.png', imageUrl: prefix + 'scene.png' });
      expect(captured.content.dramaAssets?.props[0]).toMatchObject({ relativePath: prefix + 'prop.png', imageUrl: prefix + 'prop.png' });
    }
    expect(JSON.stringify(captured)).not.toMatch(/asset:\/\/localhost|\/project\/data/);
  });

  it('导演截图已有相对引用，重开后部分缺图仍保留原槽位并允许保存', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    const paths = ['imports/package-root-0/shown.png', 'imports/package-root-0/missing.png'];
    mocks.exists.mockImplementation(async (path) => path.endsWith('shown.png'));
    const record: ProjectSaveData = { id: 'native-canvas', name: '导演截图', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'director', data: { type: 'ai-director', directorCaptureRelativePaths: paths, directorCaptureUrls: paths } }] };

    const restored = await restoreProjectRecord(record);
    expect(restored.nodes).toMatchObject([{ data: {
      directorCaptureFilePaths: ['/project/data/' + paths[0], ''], directorCaptureUrls: ['asset://localhost/project/data/' + paths[0], ''],
    } }]);
    const saved = await serializeProjectRecord(restored);
    expect(saved.nodes).toMatchObject([{ data: { directorCaptureRelativePaths: paths, directorCaptureUrls: paths } }]);
    expect(JSON.stringify(saved.nodes)).not.toContain('/project/data/');
  });

  it('导演截图新加入的缺图没有持久引用时仍拒绝保存', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.exists.mockImplementation(async (path) => path.endsWith('shown.png'));
    const record: ProjectSaveData = { id: 'native-canvas', name: '导演截图', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'director', data: { type: 'ai-director', directorCaptureRelativePaths: ['shown.png'],
        directorCaptureFilePaths: ['/project/data/shown.png', '/project/data/missing.png'],
        directorCaptureUrls: ['asset://localhost/project/data/shown.png', 'asset://localhost/project/data/missing.png'],
      } }] };
    const before = structuredClone(record);

    await expect(serializeProjectRecord(record)).rejects.toThrow('导演台素材不属于当前项目');
    expect(record).toEqual(before);
  });

  it('主画布接收已绑定子根内的本地媒体时保存原子根，无须再复制到主根', async () => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111';
    const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-11111111-1111-4111-8111-111111111111';
    const child = 'r2-33333333-3333-4333-8333-333333333333';
    const relativePath = 'imports/package-root/shared-name.png';
    const directory = '/project/data/roots/' + child;
    const filePath = directory + '/' + relativePath;
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary,
      storageBindings: [primary, child].map((rootRef) => ({ rootRef })) }, canvas: { id: canvasId, storageRootRef: primary } });
    mocks.invoke.mockResolvedValue(directory);
    mocks.exists.mockImplementation(async (path) => path === filePath);
    mocks.identifyAsset.mockResolvedValue({ assetId: 'asset-child', relativePath });
    const saved = await serializeProjectRecord({ id: canvasId, name: '主画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'node', data: { type: 'ai-image', filePath, imageUrl: 'asset://localhost' + filePath } }] });
    expect(mocks.copyFileToProjectData).not.toHaveBeenCalled();
    expect(saved.nodes).toMatchObject([{ data: { relativePath, storageRootRef: child, imageUrl: relativePath } }]);
  });

  it.each([true, false])('导入的普通媒体按原生画布子根重开和保存（子根文件存在：%s）', async (available) => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111';
    const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-11111111-1111-4111-8111-111111111111';
    const child = 'r2-33333333-3333-4333-8333-333333333333';
    const nested = 'r2-44444444-4444-4444-8444-444444444444';
    const relativePath = 'imports/package-root/shared-name.png';
    const decoyPath = '/project/data/' + relativePath;
    const childPath = '/project/data/roots/' + child + '/' + relativePath;
    const nestedPath = '/project/data/roots/' + nested + '/' + relativePath;
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary,
      storageBindings: [primary, child, nested].map((rootRef) => ({ rootRef })) }, canvas: { id: canvasId, storageRootRef: child } });
    mocks.invoke.mockImplementation(async (command: string, { rootRef }: { rootRef: string }) => {
      if (command !== 'resolve_native_project_media_subroot') throw new Error('unexpected native command');
      return '/project/data/roots/' + rootRef;
    });
    mocks.exists.mockImplementation(async (path) => path === decoyPath || path === nestedPath || (available && path === childPath));
    const record: ProjectSaveData = { id: canvasId, name: '导入的子根画布', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'node', data: { type: 'ai-image', relativePath, imageUrl: relativePath,
        storyboardOverrides: [{ storageRootRef: nested, relativePath, url: relativePath }],
      } }] };

    const restored = await restoreProjectRecord(record);
    expect(restored.nodes).toMatchObject([{ data: {
      relativePath, imageUrl: available ? 'asset://localhost' + childPath : undefined,
      storyboardOverrides: [{ storageRootRef: nested, relativePath, filePath: nestedPath, url: 'asset://localhost' + nestedPath }],
    } }]);
    expect((restored.nodes as Array<Node<BaseNodeData>>)[0].data.filePath).toBe(available ? childPath : undefined);
    expect(mocks.exists).not.toHaveBeenCalledWith(decoyPath);

    const saved = await serializeProjectRecord(restored);
    expect(saved.nodes).toEqual(record.nodes);
    expect(mocks.copyFileToProjectData).not.toHaveBeenCalled();
    expect(mocks.exists).not.toHaveBeenCalledWith(decoyPath);
  });

  it('全局来源标记经重复归一化及 JSON 往返保留，明确改绑项目后不复活旧来源', () => {
    const legacy: DramaScene = { id: 'scene-source', kind: 'scene', name: '全局复用', key: 'scene', summary: '', visualNotes: '',
      importance: 'main', confirmed: true, source: 'manual', createdAt: 1, updatedAt: 2,
      imageAssetId: 'global-source-image', imageRelativePath: 'global.png' };
    const normalized = normalizeDramaVisualAsset(legacy);
    const roundTrip = normalizeDramaVisualAsset(JSON.parse(JSON.stringify(normalizeDramaVisualAsset(normalized))) as DramaScene);
    expect(roundTrip.referenceImages?.[0]).toMatchObject({ assetId: 'global-source-image', assetSource: 'global', relativePath: 'global.png' });
    expect(syncDramaVisualAssetPrimary(roundTrip)).toMatchObject({ imageAssetId: 'global-source-image', imageRelativePath: 'global.png' });

    const reference = { ...roundTrip.referenceImages![0], assetSource: undefined,
      relativePath: 'project.png', sourceNodeId: 'project-image-node' };
    const rebound = syncDramaVisualAssetPrimary({ ...roundTrip, referenceImages: [reference] });
    expect(rebound).toMatchObject({ assetId: 'global-source-image', relativePath: 'project.png', imageNodeId: 'project-image-node' });
    expect(rebound.imageAssetId).toBeUndefined();
    expect(normalizeDramaVisualAsset(rebound).referenceImages?.[0].assetSource).toBeUndefined();
    const local = normalizeDramaVisualAsset({ ...legacy, imageAssetId: undefined, imageRelativePath: undefined,
      assetId: 'local-only', relativePath: 'local.png' });
    expect(local.referenceImages?.[0]).not.toHaveProperty('assetSource');
  });

  it.each(['missing', 'offline', 'wrong-scope'] as const)('已标全局的多图引用在索引 %s 时不借用项目同名文件或旧 URL', async (state) => {
    const projectId = `global-reference-${state}-${Date.now()}`;
    const assetId = `global-reference-${state}`;
    const relativePath = `${state}/same.png`;
    // assetIndex.path 为唯一索引；参数化用例保留各自记录，不抢占上一例的路径。
    if (state !== 'missing') await putAssetIndex({ assetId, path: `/project/data/${relativePath}`, relativePath,
      rootPath: state === 'wrong-scope' ? '/project/data' : '/global', source: state === 'wrong-scope' ? 'project' : 'global',
      projectId: state === 'wrong-scope' ? projectId : undefined, fingerprint: '1:1', size: 1, mtimeMs: 1,
      status: state === 'offline' ? 'offline' : 'online', updatedAt: 1 });
    await saveProjectToDb({ id: projectId, name: '索引边界', createdAt: 1, updatedAt: 2, nodes: [], edges: [],
      dramaAssets: { version: 2, characters: [], props: [], scenes: [{ id: 'scene', kind: 'scene', name: '场景', key: 'scene',
        summary: '', visualNotes: '', importance: 'main', confirmed: true, source: 'manual', createdAt: 1, updatedAt: 2,
        referenceImages: [{ id: 'global-ref', label: '', prompt: '', assetId, assetSource: 'global', relativePath,
          imageUrl: 'asset://localhost/old/same.png', createdAt: 1, updatedAt: 2 }], primaryReferenceImageId: 'global-ref' }],
      } } as Parameters<typeof saveProjectToDb>[0]);
    const loaded = await loadProjectData(projectId);
    expect(loaded?.dramaAssets?.scenes[0].referenceImages?.[0]).toMatchObject({ assetId, assetSource: 'global', imageUrl: undefined });
    expect(loaded?.dramaAssets?.scenes[0]).toMatchObject({ imageAssetId: assetId, imageUrl: undefined });
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('项目场景道具保留全局主图身份，重开按全局索引恢复且不复制到项目目录', async () => {
    const projectId = `project-global-library-${Date.now()}`;
    await putAssetIndex({ assetId: 'global-scene-shared', path: '/global/new-scene.png', relativePath: 'new-scene.png',
      rootPath: '/global', source: 'global', fingerprint: '1:1', size: 1, mtimeMs: 1, status: 'online', updatedAt: 1 });
    const scene = { id: 'scene', kind: 'scene' as const, name: '客厅', key: 'scene', summary: '', visualNotes: '',
      importance: 'main' as const, confirmed: true, source: 'manual' as const, createdAt: 1, updatedAt: 2,
      imageAssetId: 'global-scene-shared', imageRelativePath: 'old-scene.png', imageUrl: 'asset://localhost/global/old-scene.png' };
    mocks.identifyAsset.mockClear(); mocks.writeFile.mockClear();
    await saveProject({ id: projectId, name: '全局复用', createdAt: 1, updatedAt: 2, nodes: [], edges: [],
      dramaAssets: { version: 2, characters: [], scenes: [scene], props: [{ ...scene, id: 'prop', kind: 'prop' }] } });
    const persisted = await getProjectById(projectId) as ProjectSaveData | null;
    expect(persisted?.dramaAssets?.scenes[0]).toMatchObject({ imageAssetId: 'global-scene-shared', imageRelativePath: 'new-scene.png' });
    const loaded = await loadProjectData(projectId);
    expect(loaded?.dramaAssets?.scenes[0].imageUrl).toBe('asset://localhost/global/new-scene.png');
    expect(loaded?.dramaAssets?.props[0].imageUrl).toBe('asset://localhost/global/new-scene.png');
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('全局主图缺失时保留精确身份并清空旧图，不回落到项目同名图片', async () => {
    const projectId = `project-global-missing-${Date.now()}`;
    await saveProjectToDb({ id: projectId, name: '缺图', createdAt: 1, updatedAt: 2, nodes: [], edges: [],
      dramaAssets: { version: 2, characters: [], props: [], scenes: [{
        id: 'scene', kind: 'scene', name: '客厅', key: 'scene', summary: '', visualNotes: '', importance: 'main',
        confirmed: true, source: 'manual', createdAt: 1, updatedAt: 2, imageAssetId: 'global-image-no-index',
        imageRelativePath: 'scene.png', imageUrl: 'asset://localhost/old/scene.png',
      }] } } as Parameters<typeof saveProjectToDb>[0]);
    const loaded = await loadProjectData(projectId);
    expect(loaded?.dramaAssets?.scenes[0]).toMatchObject({ imageAssetId: 'global-image-no-index', imageUrl: undefined });
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
  });

  it('returns the persisted canvas when scanning and indexing an asset fail', async () => {
    const projectId = `project-load-${Date.now()}`;
    await saveProjectToDb({
      id: projectId,
      name: 'Recoverable project',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'image-node',
        type: 'ai-image',
        position: { x: 10, y: 20 },
        data: {
          type: 'ai-image',
          label: 'Saved image',
          assetId: 'asset-saved',
          relativePath: 'saved.png',
          imageUrl: 'asset://stale',
        },
      }],
      edges: [],
    });

    const loaded = await loadProjectData(projectId);

    expect(loaded).not.toBeNull();
    expect(loaded?.nodes).toEqual([expect.objectContaining({
      id: 'image-node',
      position: { x: 10, y: 20 },
      data: expect.objectContaining({
        assetId: 'asset-saved',
        filePath: '/project/data/saved.png',
        imageUrl: 'asset://localhost/project/data/saved.png',
      }),
    })]);
  });

  it('rebuilds character reference and voice URLs from the shared local files', async () => {
    const projectId = `project-character-${Date.now()}`;
    await saveProjectToDb({
      id: projectId,
      name: 'Character project',
      createdAt: 1,
      updatedAt: 2,
      nodes: [],
      edges: [],
      dramaAssets: {
        version: 2,
        characters: [{
          id: 'character-1',
          kind: 'character',
          name: '沈砚',
          key: 'shenyan',
          identity: '',
          summary: '',
          visualNotes: '',
          importance: 'main',
          confirmed: true,
          createdAt: 1,
          updatedAt: 2,
          source: 'manual',
          imageUrl: 'asset://stale-cover',
          primaryReferenceImageId: 'reference-1',
          referenceImages: [{
            id: 'reference-1',
            kind: 'primary',
            assetId: 'asset-reference',
            relativePath: 'character/shenyan.png',
            imageUrl: 'asset://stale',
            prompt: '',
            createdAt: 1,
            updatedAt: 2,
          }],
          primaryVoiceClipId: 'voice-1',
          voiceClips: [{
            id: 'voice-1',
            kind: 'timbre',
            assetId: 'asset-voice',
            relativePath: 'character/shenyan.mp3',
            audioUrl: 'asset://stale',
            transcript: '',
            createdAt: 1,
            updatedAt: 2,
          }],
        }],
        scenes: [],
        props: [],
      },
    } as Parameters<typeof saveProjectToDb>[0]);

    const loaded = await loadProjectData(projectId);
    const character = loaded?.dramaAssets?.characters[0];

    expect(character?.referenceImages?.[0]).toEqual(expect.objectContaining({
      filePath: '/project/data/character/shenyan.png',
      imageUrl: 'asset://localhost/project/data/character/shenyan.png',
    }));
    expect(character?.voiceClips?.[0]).toEqual(expect.objectContaining({
      filePath: '/project/data/character/shenyan.mp3',
      audioUrl: 'asset://localhost/project/data/character/shenyan.mp3',
    }));
    expect(character?.imageUrl).toBe('asset://localhost/project/data/character/shenyan.png');
  });

  it('便携快照异机落库后恢复媒体和参考图展示，实际选图可用且再导出不改变快照', async () => {
    const sourceId = 'portable-source', recipientId = `portable-recipient-${Date.now()}`;
    mocks.identifyAsset.mockImplementation(async (path: string) => ({ assetId: `portable-${path}`, relativePath: path.slice('/recipient/data/'.length) }));
    const paths = ['图片/角色.png', '视频/动作.mp4', '声音/角色.wav', '说明.md'];
    const source: ProjectSaveData = {
      id: sourceId, name: '跨设备项目', createdAt: 1, updatedAt: 2, edges: [], groups: [],
      nodes: [
        { id: 'image', type: 'source-image', data: { type: 'source-image', relativePath: paths[0], imageUrl: 'asset://localhost/old/image.png' } },
        { id: 'video', type: 'ai-video', data: { type: 'ai-video', relativePath: paths[1], videoUrl: 'asset://localhost/old/video.mp4',
          videoReferences: [{ id: 'reference', kind: 'frame', role: 'reference', relativePath: paths[0], url: 'asset://localhost/old/reference.png' }] } },
        { id: 'audio', data: { type: 'source-audio', relativePath: paths[2], audioUrl: 'asset://localhost/old/audio.wav' } },
        { id: 'markdown', type: 'ai-markdown', data: { type: 'ai-markdown', relativePath: paths[3], output: '# 原文\n中文说明' } },
        { id: 'sheet', data: { type: 'ai-shotlist', shotlistRows: [{ id: 'shot', shotNo: '1',
          frame: { nodeId: 'image', kind: 'image', relativePath: paths[0], url: 'asset://localhost/old/frame.png' },
          video: { nodeId: 'video', kind: 'video', relativePath: paths[1], url: 'asset://localhost/old/shot.mp4' } }] } },
        { id: 'grid', data: { type: 'ai-storyboard', storyboardOverrides: [{ relativePath: paths[0], url: 'asset://localhost/old/cell.png' }] } },
        { id: 'workflow', data: { type: 'ai-image', relativePath: paths[0], imageUrl: 'asset://localhost/old/primary.png',
          runninghubOutputs: [{ kind: 'image', relativePath: paths[0], url: 'asset://localhost/old/result.png' }],
          workflowApiOutputs: [{ kind: 'video', relativePath: paths[1], url: 'asset://localhost/old/result.mp4' }] } },
        { id: 'director', data: { type: 'ai-director', directorCaptureRelativePaths: [paths[0]], directorCaptureUrls: ['asset://localhost/old/capture.png'] } },
      ],
      settings: { visualStyle: { styleReference: { relativePath: paths[0], imageUrl: 'asset://localhost/old/style.png' } } } as ProjectSaveData['settings'],
      dramaAssets: normalizeDramaAssetLibrary({ version: 2, characters: [{ id: 'hero', name: '角色', kind: 'character', relativePath: paths[0],
        referenceImages: [{ id: 'hero-reference', kind: 'primary', relativePath: paths[0], imageUrl: 'asset://localhost/old/hero.png' }],
        primaryReferenceImageId: 'hero-reference',
        voiceClips: [{ id: 'hero-voice', kind: 'timbre', relativePath: paths[2], audioUrl: 'asset://localhost/old/voice.wav' }],
        actions: [{ id: 'hero-action', name: '动作', prompt: '转身',
          media: [{ id: 'hero-action-media', kind: 'video', relativePath: paths[1], url: 'asset://localhost/old/action.mp4' }] }] }],
        scenes: [{ id: 'scene', name: '场景', kind: 'scene', relativePath: paths[0], referenceImages: [{ id: 'scene-reference', relativePath: paths[0], imageUrl: 'asset://localhost/old/scene.png' }] }],
        props: [{ id: 'prop', name: '道具', kind: 'prop', relativePath: paths[0], referenceImages: [{ id: 'prop-reference', relativePath: paths[0], imageUrl: 'asset://localhost/old/prop.png' }] }],
      }),
    };
    const assets = paths.map((path, index) => ({ path, bytes: index + 1, sha256: String(index + 1).repeat(64) }));
    const captured = captureExchangeSnapshot([source], assets, null);
    const identities: ProjectExchangeIdentity[] = [{ kind: 'project', scopeId: sourceId, id: sourceId, localId: recipientId }];
    const published = new Map([...captured.files].map(([id, path]) => [id, `imports/portable/${id}/${path.split('/').pop()}`]));
    const imported = materializeExchangeSnapshot(captured.snapshot, identities, [], '接收方目录', published);
    for (const [id, path] of published) identities.push({ kind: 'file', scopeId: sourceId, id, localId: path });
    const state: ProjectExchangeState = { ownerId: recipientId, lineageId: captured.snapshot.lineageId, rootProjectId: sourceId,
      headRevisionId: 'a'.repeat(64), stateVersion: 1, identities };
    const receivedAssets = [...captured.files].map(([id, path]) => ({ ...assets.find((asset) => asset.path === path)!, path: published.get(id)! }));
    const importedNodes = imported[0].nodes as Array<{ id: string; data: Record<string, unknown> }>;
    expect(importedNodes.find((node) => node.id === 'image')?.data).not.toHaveProperty('imageUrl');
    await saveProjectToDb(imported[0]);
    mocks.getProjectDataDir.mockResolvedValue('/recipient/data');
    const loaded = (await loadProjectData(recipientId))!;
    const nodes = loaded.nodes as Array<{ id: string; data: Record<string, unknown> }>;
    const data = (id: string) => nodes.find((node) => node.id === id)!.data;
    const url = (sourcePath: string) => `asset://localhost/recipient/data/${published.get([...captured.files].find(([, path]) => path === sourcePath)![0])}`;
    expect(data('image').imageUrl).toBe(url(paths[0]));
    expect(data('video').videoUrl).toBe(url(paths[1]));
    expect(data('audio').audioUrl).toBe(url(paths[2]));
    expect(data('markdown').output).toBe('# 原文\n中文说明');
    expect(data('markdown')).not.toHaveProperty('imageUrl');
    expect(data('video').videoReferences).toMatchObject([{ url: url(paths[0]) }]);
    expect(data('sheet').shotlistRows).toMatchObject([{ frame: { url: url(paths[0]) }, video: { url: url(paths[1]) } }]);
    expect(data('grid').storyboardOverrides).toMatchObject([{ url: url(paths[0]) }]);
    expect(data('workflow').runninghubOutputs).toMatchObject([{ url: url(paths[0]) }]);
    expect(data('workflow').workflowApiOutputs).toMatchObject([{ url: url(paths[1]) }]);
    expect(data('director').directorCaptureUrls).toEqual([url(paths[0])]);
    expect(loaded.settings?.visualStyle?.styleReference?.imageUrl).toBe(url(paths[0]));
    const library = loaded.dramaAssets!;
    expect(library.characters[0].voiceClips?.[0].audioUrl).toBe(url(paths[2]));
    expect(library.characters[0].actions?.[0].media?.[0].url).toBe(url(paths[1]));
    for (const asset of [library.characters[0], library.scenes[0], library.props[0]]) {
      const referenceId = asset.referenceImages![0].id;
      expect(resolveDramaAssetImageRef(asset, nodes, referenceId)?.imageUrl).toBe(url(paths[0]));
    }
    expect(captureExchangeSnapshot([loaded], receivedAssets, state, captured.snapshot).snapshot).toEqual(captured.snapshot);
    await saveProject(loaded);
    const saved = (await getProjectById(recipientId))! as ProjectSaveData;
    const savedWorkflow = (saved.nodes as Array<{ id: string; data: Record<string, unknown> }>).find((node) => node.id === 'workflow')!;
    for (const field of ['runninghubOutputs', 'workflowApiOutputs']) {
      const output = (savedWorkflow.data[field] as Array<Record<string, unknown>>)[0];
      expect(output.relativePath).toEqual(expect.stringMatching(/^imports\/portable\//));
      expect(output).not.toHaveProperty('filePath');
    }
    expect(captureExchangeSnapshot([saved], receivedAssets, state, captured.snapshot).snapshot).toEqual(captured.snapshot);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('便携媒体文件缺失时保留引用，不伪造可用的展示地址', async () => {
    mocks.exists.mockResolvedValue(false);
    mocks.scanDirectoryFiles.mockResolvedValue(scanResult());
    const projectId = `portable-missing-${Date.now()}`;
    await saveProjectToDb({ id: projectId, name: '缺失媒体', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'image', data: { type: 'source-image', relativePath: 'missing.png' } }],
    });
    const loaded = await loadProjectData(projectId);
    expect((loaded?.nodes as Array<{ data: Record<string, unknown> }>)[0].data).toEqual({ type: 'source-image', relativePath: 'missing.png' });
  });

  it('persists URL-only video references with local identities and restores them in the new directory', async () => {
    mocks.identifyAsset.mockResolvedValue({ assetId: 'asset-hero-image', relativePath: 'character/hero.png' });
    const projectId = `project-video-reference-save-${Date.now()}`;
    const localUrl = 'http://asset.localhost/%2Fproject%2Fdata%2Fcharacter%2Fhero.png';
    const references = [
      { id: 'character:hero', kind: 'character', role: 'reference', url: localUrl },
      { id: 'volcengine-asset:remote-hero', kind: 'volcengine-asset', role: 'reference',
        provider: 'volcengine', assetId: 'remote-hero', url: 'asset://remote-hero' },
      { id: 'remote-image', kind: 'frame', role: 'last_frame', url: 'https://cdn.example/frame.png' },
    ];
    await saveProject({
      id: projectId, name: 'Video references', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'video', data: { type: 'ai-video', videoReferences: references } }], edges: [],
    });
    const stored = await getProjectById(projectId) as { nodes: Array<{ data: {
      videoReferences: Array<Record<string, unknown>>;
    } }> };
    expect(stored.nodes[0].data.videoReferences[0]).toMatchObject({
      url: localUrl, assetId: 'asset-hero-image', relativePath: 'character/hero.png',
    });
    expect(stored.nodes[0].data.videoReferences[0]).not.toHaveProperty('filePath');
    expect(stored.nodes[0].data.videoReferences.slice(1)).toEqual(references.slice(1));
    expect(references[0]).not.toHaveProperty('assetId');

    mocks.getProjectDataDir.mockResolvedValue('/project/moved');
    const loaded = await loadProjectData(projectId);
    const restored = loaded?.nodes as typeof stored.nodes;
    expect(restored[0].data.videoReferences[0]).toMatchObject({
      url: 'asset://localhost/project/moved/character/hero.png', filePath: '/project/moved/character/hero.png',
    });
    expect(restored[0].data.videoReferences.slice(1)).toEqual(references.slice(1));
  });

  it.each([false, true])('recovers legacy character media by exact URLs (shared library: %s)', async (sharedLibrary) => {
    const projectId = `project-video-reference-legacy-${Date.now()}`;
    const imageUrl = 'http://asset.localhost/%2Fold-project%2Fcharacter%2Fhero.png';
    const audioUrl = 'http://asset.localhost/%2Fold-project%2Fcharacter%2Fhero.wav';
    const unmatchedUrl = 'http://asset.localhost/%2Fold-project%2Fcharacter%2Fdeleted.png';
    const input: ProjectSaveData = {
      id: projectId, name: 'Legacy references', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'video', data: { type: 'ai-video', videoReferences: [
        { id: 'character:hero', kind: 'character', role: 'reference', url: imageUrl },
        { id: 'character:hero:voice', kind: 'character', mediaKind: 'audio', role: 'reference_audio', url: audioUrl },
        { id: 'character:deleted', kind: 'character', role: 'reference', url: unmatchedUrl },
      ] } }],
      dramaAssets: {
        version: 2, scenes: [], props: [], characters: [{
          id: 'hero', kind: 'character', name: '主角', key: 'hero', identity: '', summary: '', visualNotes: '',
          importance: 'main', confirmed: true, createdAt: 1, updatedAt: 2, source: 'manual',
          primaryReferenceImageId: 'new-primary',
          referenceImages: [
            { id: 'original', kind: 'primary', assetId: 'asset-hero-image', relativePath: 'character/hero.png',
              imageUrl, prompt: '', createdAt: 1, updatedAt: 2 },
            { id: 'new-primary', kind: 'primary', assetId: 'asset-new-image', relativePath: 'character/new.png',
              imageUrl: 'http://asset.localhost/%2Fold-project%2Fcharacter%2Fnew.png', prompt: '', createdAt: 1, updatedAt: 2 },
          ],
          voiceClips: [{ id: 'voice', kind: 'timbre', assetId: 'asset-hero-voice', relativePath: 'character/hero.wav',
            audioUrl, transcript: '', createdAt: 1, updatedAt: 2 }],
        }],
      },
    };
    const ownerId = `${projectId}-series`;
    if (sharedLibrary) await saveProjectToDb({ ...input, id: ownerId, nodes: [] });
    const episodeInput: ProjectSaveData = {
      ...input, parentId: sharedLibrary ? ownerId : undefined,
      dramaAssets: sharedLibrary ? undefined : input.dramaAssets,
    };
    await saveProjectToDb(episodeInput);
    const loaded = await loadProjectData(projectId);
    const restored = loaded?.nodes as Array<{ data: { videoReferences: Array<Record<string, unknown>> } }>;
    expect(restored[0].data.videoReferences[0]).toMatchObject({
      url: 'asset://localhost/project/data/character/hero.png', assetId: 'asset-hero-image',
    });
    expect(restored[0].data.videoReferences[1]).toMatchObject({
      url: 'asset://localhost/project/data/character/hero.wav', assetId: 'asset-hero-voice', role: 'reference_audio',
    });
    expect(restored[0].data.videoReferences[2].url).toBe(unmatchedUrl);
    const stored = await getProjectById(projectId) as { nodes: typeof restored };
    expect(stored.nodes[0].data.videoReferences[0].url).toBe(imageUrl);
    expect(stored.nodes[0].data.videoReferences[0]).not.toHaveProperty('assetId');
  });

  it('只保存画布时从共享库恢复旧视频引用，并跳过其他素材的文件检查', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('series');
    const image = (id: string) => ({ id, kind: 'primary' as const, assetId: `asset-${id}`, relativePath: `${id}.png`,
      imageUrl: `asset://localhost/project/data/${id}.png`, prompt: '', createdAt: 1, updatedAt: 2 });
    const selected = image('selected');
    const record: ProjectSaveData = {
      id: 'canvas', parentId: 'series', name: '分集', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'video', data: { type: 'ai-video', videoReferences: [
        { id: 'character:hero', kind: 'character', role: 'reference', url: selected.imageUrl },
      ] } }],
      dramaAssets: { version: 2, scenes: [], props: [], characters: [{
        id: 'hero', kind: 'character', name: '主角', key: 'hero', identity: '', summary: '', visualNotes: '',
        importance: 'main', confirmed: true, createdAt: 1, updatedAt: 2, source: 'manual',
        primaryReferenceImageId: 'other', referenceImages: [selected, image('other')],
      }] },
    };

    const saved = await serializeProjectRecord(record, { includeDramaAssets: false });

    expect(saved.dramaAssets).toBeUndefined();
    expect(saved.nodes).toMatchObject([{ data: { videoReferences: [
      { assetId: selected.assetId, relativePath: selected.relativePath, url: selected.relativePath },
    ] } }]);
    expect(mocks.exists).toHaveBeenCalledExactlyOnceWith('/project/data/selected.png');
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
  });

  it('collapses character media file paths into asset ids when saving', async () => {
    mocks.identifyAsset.mockResolvedValue({
      assetId: 'asset-shared',
      relativePath: 'character/shared.mp3',
    });
    const projectId = `project-save-${Date.now()}`;

    await saveProject({
      id: projectId,
      name: 'Character save',
      createdAt: 1,
      updatedAt: 2,
      nodes: [],
      edges: [],
      dramaAssets: {
        version: 2,
        characters: [{
          id: 'character-1',
          kind: 'character',
          name: '沈砚',
          key: 'shenyan',
          identity: '',
          summary: '',
          visualNotes: '',
          importance: 'main',
          confirmed: true,
          createdAt: 1,
          updatedAt: 2,
          source: 'manual',
          referenceImages: [],
          voiceClips: [{
            id: 'voice-1',
            kind: 'timbre',
            filePath: '/project/data/character/shared.mp3',
            audioUrl: 'asset://localhost/project/data/character/shared.mp3',
            transcript: '',
            createdAt: 1,
            updatedAt: 2,
          }],
        }],
        scenes: [],
        props: [],
      },
    });

    const record = await getProjectById(projectId) as { dramaAssets?: { characters: Array<{
      voiceClips?: Array<Record<string, unknown>>;
    }> } } | undefined;
    const persistedClip = record?.dramaAssets?.characters[0]?.voiceClips?.[0];

    expect(persistedClip).toEqual(expect.objectContaining({
      assetId: 'asset-shared',
      relativePath: 'character/shared.mp3',
    }));
    expect(persistedClip).not.toHaveProperty('filePath');
  });

  it('skips the directory scan and re-identification while every asset stays in place', async () => {
    const projectId = `project-fast-${Date.now()}`;
    await saveProjectToDb({
      id: projectId,
      name: 'Unchanged project',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'image-node',
        type: 'ai-image',
        position: { x: 0, y: 0 },
        data: { type: 'ai-image', assetId: 'asset-saved', relativePath: 'saved.png', imageUrl: 'asset://stale' },
      }],
      edges: [],
    });

    const loaded = await loadProjectData(projectId);

    expect(mocks.scanDirectoryFiles).not.toHaveBeenCalled();
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    expect((loaded?.nodes as Array<{ data: { filePath?: string } }>)[0].data.filePath)
      .toBe('/project/data/saved.png');
  });

  it('序列化成片快照并在源节点已删除、项目目录变化后恢复同一视频', async () => {
    mocks.identifyAsset.mockResolvedValue({ assetId: 'shot-video', relativePath: 'final.mp4' });
    const projectId = `project-shot-video-${Date.now()}`;
    await saveProject({
      id: projectId, name: '成片快照', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'sheet', data: { type: 'ai-shotlist', shotlistRows: [{
        id: 'shot-1', shotNo: '1', frame: null,
        video: { nodeId: 'deleted-source', kind: 'video', url: 'asset://localhost/project/data/final.mp4',
          filePath: '/project/data/final.mp4', sourceDuration: 4.5 },
      }] } }],
    });
    const persisted = await getProjectById(projectId) as unknown as {
      nodes: Array<{ data: { shotlistRows: Array<{ video: Record<string, unknown> }> } }>;
    };
    expect(persisted.nodes[0].data.shotlistRows[0].video).toMatchObject({
      nodeId: 'deleted-source', kind: 'video', assetId: 'shot-video', relativePath: 'final.mp4', sourceDuration: 4.5,
    });
    expect(persisted.nodes[0].data.shotlistRows[0].video).not.toHaveProperty('filePath');

    mocks.getProjectDataDir.mockResolvedValue('/project/moved');
    mocks.identifyAsset.mockClear();
    const loaded = await loadProjectData(projectId) as unknown as typeof persisted;
    expect(loaded.nodes[0].data.shotlistRows[0].video).toMatchObject({
      nodeId: 'deleted-source', assetId: 'shot-video', relativePath: 'final.mp4',
      filePath: '/project/moved/final.mp4', url: 'asset://localhost/project/moved/final.mp4',
    });
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
  });

  it('成片快照素材缺失也触发索引恢复扫描并保留稳定身份', async () => {
    mocks.exists.mockResolvedValue(false);
    mocks.scanDirectoryFiles.mockResolvedValue(scanResult());
    const projectId = `project-shot-video-missing-${Date.now()}`;
    await saveProjectToDb({ id: projectId, name: '缺失成片', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'sheet', data: { type: 'ai-shotlist', shotlistRows: [{ id: 'shot-1', shotNo: '1',
        video: { nodeId: 'deleted-source', kind: 'video', assetId: 'missing-video', relativePath: 'missing.mp4' },
      }] } }],
    });
    const loaded = await loadProjectData(projectId) as unknown as {
      nodes: Array<{ data: { shotlistRows: Array<{ video: Record<string, unknown> }> } }>;
    };
    expect(mocks.scanDirectoryFiles).toHaveBeenCalledWith('/project/data', {
      source: 'project', projectId, excludedRootDirectories: ['.thumbnail'],
    });
    expect(loaded.nodes[0].data.shotlistRows[0].video).toEqual({
      nodeId: 'deleted-source', kind: 'video', assetId: 'missing-video', relativePath: 'missing.mp4',
    });
  });

  it('excludes the project thumbnail cache when rebuilding the index for a missing asset', async () => {
    mocks.exists.mockResolvedValue(false);
    mocks.scanDirectoryFiles.mockResolvedValue(scanResult());
    const projectId = `project-missing-${Date.now()}`;
    await saveProjectToDb({
      id: projectId,
      name: 'Missing asset',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{ id: 'missing', data: { assetId: 'missing', relativePath: 'missing.png' } }],
      edges: [],
    });

    await loadProjectData(projectId);

    expect(mocks.scanDirectoryFiles).toHaveBeenCalledWith('/project/data', {
      source: 'project', projectId,
      excludedRootDirectories: ['.thumbnail'],
    });
  });

  it('keeps the newest generation when the record still carries a runtime file path', async () => {
    const projectId = `project-latest-${Date.now()}`;
    // 上一次保存没能收敛身份（identifyAsset 失败）：filePath 是最后一次生成的图，
    // assetId / relativePath 还停在上一张上。
    await saveProjectToDb({
      id: projectId,
      name: 'Regenerated node',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'image-node',
        type: 'ai-image',
        position: { x: 0, y: 0 },
        data: {
          type: 'ai-image',
          assetId: 'asset-first',
          relativePath: 'shot.png',
          filePath: '/project/data/shot (2).png',
          imageUrl: 'asset://stale',
        },
      }],
      edges: [],
    });

    const loaded = await loadProjectData(projectId);

    expect((loaded?.nodes as Array<{ data: { filePath?: string; imageUrl?: string } }>)[0].data)
      .toMatchObject({
        filePath: '/project/data/shot (2).png',
        imageUrl: 'asset://localhost/project/data/shot (2).png',
      });
  });

  it('reuses the recorded asset identity when saving an unmoved file', async () => {
    const projectId = `project-fast-save-${Date.now()}`;

    await saveProject({
      id: projectId,
      name: 'Unmoved save',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'image-node',
        data: { assetId: 'asset-saved', relativePath: 'saved.png', filePath: '/project/data/saved.png' },
      }],
      edges: [],
    });

    const record = await getProjectById(projectId) as { nodes: Array<{ data: Record<string, unknown> }> };

    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    expect(record.nodes[0].data).toEqual({ assetId: 'asset-saved', relativePath: 'saved.png' });
  });

  it('checks a shared path once per save across nodes, references, settings and the asset library', async () => {
    const reference = { assetId: 'shared', relativePath: 'shared.png', filePath: '/project/data/shared.png',
      imageUrl: 'asset://localhost/project/data/shared.png' };
    const project = {
      id: `shared-save-${Date.now()}`, name: 'Shared asset', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'a', data: reference }, { id: 'b', data: { ...reference,
        storyboardOverrides: [{ ...reference, url: reference.imageUrl }],
        videoReferences: [{ ...reference, url: reference.imageUrl }],
      } }], edges: [],
      settings: { visualStyle: { styleReference: { ...reference, fileName: 'shared.png' } } },
      dramaAssets: { version: 2, characters: [], scenes: [{ ...reference, id: 'scene', kind: 'scene', name: '场景',
        key: 'scene', summary: '', visualNotes: '', importance: 'supporting', confirmed: true,
        source: 'manual', createdAt: 1, updatedAt: 2 }], props: [] },
    } as ProjectSaveData;

    await saveProject(project);
    expect(mocks.exists).toHaveBeenCalledExactlyOnceWith('/project/data/shared.png');
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    await saveProject(project);
    expect(mocks.exists).toHaveBeenCalledTimes(2);
  });

  it('shares load path checks without reusing file state across later loads or projects', async () => {
    const reference = { assetId: 'shared', relativePath: 'shared.png', imageUrl: 'asset://localhost/project/data/shared.png' };
    const record = {
      id: `shared-load-${Date.now()}`, name: 'Shared asset', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'a', data: reference }, { id: 'b', data: { ...reference,
        videoReferences: [{ ...reference, url: reference.imageUrl }],
      } }], edges: [],
      settings: { visualStyle: { styleReference: { ...reference, fileName: 'shared.png' } } },
      dramaAssets: { version: 2, characters: [], scenes: [{ ...reference, id: 'scene', kind: 'scene', name: '场景',
        key: 'scene', summary: '', visualNotes: '', importance: 'supporting', confirmed: true,
        source: 'manual', createdAt: 1, updatedAt: 2 }], props: [] },
    } as ProjectSaveData;
    await saveProjectToDb(record);
    await saveProjectToDb({ ...record, id: `${record.id}-other` });

    await loadProjectData(record.id);
    expect(mocks.exists).toHaveBeenCalledExactlyOnceWith('/project/data/shared.png');
    await loadProjectData(record.id);
    expect(mocks.exists).toHaveBeenCalledTimes(2);
    await loadProjectData(`${record.id}-other`);
    expect(mocks.exists).toHaveBeenCalledTimes(3);
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
  });

  it('bounds node restoration concurrency while preserving node order', async () => {
    let active = 0;
    let peak = 0;
    mocks.exists.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return true;
    });
    const projectId = `bounded-load-${Date.now()}`;
    const nodes = Array.from({ length: 20 }, (_, index) => ({ id: `n${index}`,
      data: { assetId: `asset${index}`, relativePath: `image${index}.png` } }));
    await saveProjectToDb({ id: projectId, name: 'Bounded load', createdAt: 1, updatedAt: 2, nodes, edges: [] });

    const loaded = await loadProjectData(projectId);

    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect((loaded?.nodes as typeof nodes).map((node) => node.id)).toEqual(nodes.map((node) => node.id));
  });

  it('normalizes Windows path separators without merging case-sensitive non-Windows paths', async () => {
    const windowsId = `normalized-load-${Date.now()}`;
    mocks.getProjectDataDir.mockResolvedValue('C:/project/data');
    await saveProjectToDb({ id: windowsId, name: 'Windows paths', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'a', data: { assetId: 'shared', relativePath: 'folder/shared.png' } },
        { id: 'b', data: { assetId: 'shared', relativePath: 'folder\\shared.png' } }], edges: [],
    });
    await loadProjectData(windowsId);
    expect(mocks.exists).toHaveBeenCalledOnce();

    mocks.exists.mockClear();
    mocks.getProjectDataDir.mockResolvedValue('/project/data');
    const sensitiveId = `${windowsId}-sensitive`;
    await saveProjectToDb({ id: sensitiveId, name: 'Distinct paths', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'a', data: { assetId: 'lower', relativePath: 'a.png' } },
        { id: 'b', data: { assetId: 'upper', relativePath: 'A.png' } }], edges: [],
    });
    await loadProjectData(sensitiveId);
    expect(mocks.exists).toHaveBeenCalledTimes(2);
  });

  it('observes a file that reappears during missing-asset recovery', async () => {
    let recovered = false;
    mocks.exists.mockImplementation(async () => recovered);
    mocks.scanDirectoryFiles.mockImplementation(async () => { recovered = true; return scanResult(); });
    const projectId = `reappeared-load-${Date.now()}`;
    await saveProjectToDb({ id: projectId, name: 'Recovered file', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'a', data: { assetId: 'saved', relativePath: 'saved.png' } }], edges: [],
    });

    const loaded = await loadProjectData(projectId);

    expect((loaded?.nodes as Array<{ data: { filePath?: string } }>)[0].data.filePath).toBe('/project/data/saved.png');
    expect(mocks.exists).toHaveBeenCalledTimes(2);
  });

  it('bounds recovery path checks and reuses the scan without registering every file again', async () => {
    let active = 0;
    let peak = 0;
    mocks.exists.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return false;
    });
    const files = Array.from({ length: 12 }, (_, index) => ({ name: `image${index}.png`,
      path: `/project/data/image${index}.png`, relativePath: `image${index}.png`, assetId: `asset${index}`,
      size: 10, category: 'image' as const }));
    mocks.scanDirectoryFiles.mockResolvedValue(scanResult({ files }));
    const projectId = `bounded-recovery-${Date.now()}`;
    await saveProjectToDb({ id: projectId, name: 'Recovery', createdAt: 1, updatedAt: 2,
      nodes: files.map((_, index) => ({ id: `n${index}`, data: { assetId: `asset${index}`, relativePath: `image${index}.png` } })),
      edges: [],
    });

    await loadProjectData(projectId);

    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect(mocks.scanDirectoryFiles).toHaveBeenCalledExactlyOnceWith('/project/data', {
      source: 'project', projectId, excludedRootDirectories: ['.thumbnail'],
    });
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    expect(mocks.exists).toHaveBeenCalledTimes(files.length * 2);
  });

  it('reuses real scan registration once and does not reindex retired copies or thumbnail files', async () => {
    const projectId = `single-scan-recovery-${Date.now()}`;
    const directory = `/project/${projectId}`;
    const assetId = `${projectId}-image`;
    const currentPath = `${directory}/current.png`;
    const oldPath = `${directory}/old.png`;
    mocks.getProjectDataDir.mockResolvedValue(directory);
    mocks.exists.mockResolvedValueOnce(false).mockResolvedValue(true);
    mocks.stat.mockResolvedValue({ size: 10, mtime: new Date(20) });
    mocks.readDir.mockResolvedValue([
      { name: 'old.png', isFile: true, isDirectory: false, isSymlink: false },
      { name: 'current.png', isFile: true, isDirectory: false, isSymlink: false },
      { name: '.thumbnail', isFile: false, isDirectory: true, isSymlink: false },
    ]);
    await putAssetIndex({ assetId, path: currentPath, rootPath: directory, relativePath: 'current.png',
      source: 'project', projectId, size: 10, mtimeMs: 20, fingerprint: '10:20', status: 'online', updatedAt: 1 });
    const { persistMediaRelocation } = await import('../../src/services/indexedDb/mediaRelocations');
    await persistMediaRelocation({ projectId, oldPath, newPath: currentPath,
      assetUrl: `asset://localhost${currentPath}`, relativePath: 'current.png' });
    const realIndex = await vi.importActual<typeof import('../../src/services/fs/assetIndex')>('../../src/services/fs/assetIndex');
    const realLibrary = await vi.importActual<typeof import('../../src/services/fs/assetLibrary')>('../../src/services/fs/assetLibrary');
    mocks.identifyAsset.mockImplementation(realIndex.identifyAsset);
    mocks.scanDirectoryFiles.mockImplementation(realLibrary.scanDirectoryFiles);
    await saveProjectToDb({ id: projectId, name: 'Single recovery scan', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'image', data: { type: 'source-image', assetId, relativePath: 'current.png' } }],
    });

    const loaded = await loadProjectData(projectId);

    expect(mocks.scanDirectoryFiles).toHaveBeenCalledExactlyOnceWith(directory, {
      source: 'project', projectId, excludedRootDirectories: ['.thumbnail'],
    });
    expect(mocks.stat).toHaveBeenCalledExactlyOnceWith(currentPath);
    expect(mocks.identifyAsset).toHaveBeenCalledExactlyOnceWith(currentPath, {
      assetId: undefined, rootPath: directory, source: 'project', projectId, size: 10, mtimeMs: 20,
    }, undefined);
    expect(mocks.readDir).toHaveBeenCalledExactlyOnceWith(directory);
    expect(mocks.exists).toHaveBeenCalledTimes(2);
    expect(await getAssetIndexByPath(oldPath)).toBeUndefined();
    expect(await getAssetIndexById(assetId)).toMatchObject({ path: currentPath, source: 'project', projectId, mtimeMs: 20 });
    expect((loaded?.nodes as Array<{ data: { filePath?: string } }>)[0].data.filePath).toBe(currentPath);
  });

  it('restores a renamed asset from the identity registered by the recovery scan', async () => {
    const projectId = `renamed-scan-recovery-${Date.now()}`;
    const directory = `/project/${projectId}`;
    const assetId = `${projectId}-image`;
    const oldPath = `${directory}/old.png`;
    const newPath = `${directory}/renamed.png`;
    mocks.getProjectDataDir.mockResolvedValue(directory);
    mocks.exists.mockImplementation(async (path: string) => path === newPath);
    mocks.stat.mockResolvedValue({ size: 10, mtime: new Date(20) });
    const realIndex = await vi.importActual<typeof import('../../src/services/fs/assetIndex')>('../../src/services/fs/assetIndex');
    mocks.identifyAsset.mockImplementation(realIndex.identifyAsset);
    mocks.resolveIndexedAssetPath.mockImplementation(realIndex.resolveIndexedAssetPath);
    mocks.scanDirectoryFiles.mockImplementation(async () => {
      await putAssetIndex({ assetId, path: newPath, rootPath: directory, relativePath: 'renamed.png',
        source: 'project', projectId, size: 10, mtimeMs: 20, fingerprint: '10:20', status: 'online', updatedAt: 1 });
      return scanResult({ files: [{ assetId, path: newPath, relativePath: 'renamed.png', name: 'renamed.png',
        size: 10, category: 'image', source: 'project' }] });
    });
    await saveProjectToDb({ id: projectId, name: 'Renamed recovery', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'image', data: { type: 'source-image', assetId, relativePath: 'old.png' } }],
    });

    const loaded = await loadProjectData(projectId);

    expect(mocks.scanDirectoryFiles).toHaveBeenCalledTimes(1);
    expect(mocks.resolveIndexedAssetPath).toHaveBeenCalledTimes(2);
    expect(mocks.exists.mock.calls.filter(([path]) => path === oldPath)).toHaveLength(2);
    // 仅改名后的单个引用需要重新核对身份，不再对扫描结果整批登记。
    expect(mocks.identifyAsset).toHaveBeenCalledExactlyOnceWith(newPath, {
      assetId, rootPath: directory, projectId, source: 'project',
    });
    expect((loaded?.nodes as Array<{ data: Record<string, unknown> }>)[0].data).toMatchObject({
      assetId, relativePath: 'renamed.png', filePath: newPath, imageUrl: `asset://localhost${newPath}`,
    });
    expect(await getAssetIndexById(assetId)).toMatchObject({ path: newPath, source: 'project', projectId });
  });

  it.each(['failed', 'partial', 'truncated'] as const)('keeps the persisted canvas and retries recovery after a %s scan', async (state) => {
    const projectId = `incomplete-scan-${state}-${Date.now()}`;
    const nodes = [{ id: 'image', position: { x: 10, y: 20 },
      data: { type: 'source-image', assetId: 'missing', relativePath: 'missing.png' } }];
    mocks.exists.mockResolvedValue(false);
    const result = scanResult({ complete: false, failedFiles: state === 'partial' ? 2 : 0,
      failedDirectories: state === 'partial' ? 1 : 0, truncated: state === 'truncated' });
    if (state !== 'failed') mocks.scanDirectoryFiles.mockResolvedValue(result);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await saveProjectToDb({ id: projectId, name: 'Incomplete recovery', createdAt: 1, updatedAt: 2, nodes, edges: [] });

    const loaded = await loadProjectData(projectId);

    expect(loaded?.nodes).toEqual(nodes);
    expect(mocks.scanDirectoryFiles).toHaveBeenCalledTimes(1);
    expect(mocks.exists).toHaveBeenCalledTimes(2);
    expect(mocks.identifyAsset).not.toHaveBeenCalled();
    if (state === 'failed') {
      expect(warn).toHaveBeenCalledWith('[项目加载] 资产目录扫描失败，已继续加载画布', { projectId });
    } else {
      expect(warn).toHaveBeenCalledWith('[项目加载] 资产索引扫描未完成，已继续加载画布', {
        projectId, failedFiles: result.failedFiles, failedDirectories: result.failedDirectories, truncated: result.truncated,
      });
    }
  });

  it('新项目已有可移植 relativePath 即使缺盘或残留本机地址仍可剥离保存，且方舟 asset:// 引用不被误拒', async () => {
    const factory = new IDBFactory();
    const initial = await createNativeProject({
      name: '导入后编辑项目',
      projectId: 'p2-33333333-3333-4333-8333-333333333333',
      canvasId: 'c2-44444444-4444-4444-8444-444444444444',
    }, { factory });
    const canvas = initial.canvas!;
    mocks.getNativeProjectOwner.mockReturnValue(initial.project.id);
    mocks.nativeSelection.mockResolvedValue({ project: initial.project, canvas });
    mocks.getProjectDataDir.mockResolvedValue('C:/项目');
    mocks.exists.mockResolvedValue(false);

    const record: ProjectSaveData = {
      id: canvas.id,
      name: '导入后编辑项目',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'n-imported',
        type: 'ai-video',
        position: { x: 0, y: 0 },
        data: {
          type: 'ai-video',
          relativePath: 'imports/op-root-0/clip.mp4',
          filePath: 'D:/sender/clip.mp4',
          videoUrl: 'http://asset.localhost/D%3A%2Fsender%2Fclip.mp4',
          thumbnailUrl: 'file:///D:/sender/thumb.png',
          videoReferences: [{
            id: 'vref-1',
            kind: 'volcengine-asset',
            provider: 'volcengine',
            assetId: 'asset-volc-001',
            url: 'asset://asset-volc-001',
            name: '方舟角色',
          }],
        },
      }],
      edges: [],
      groups: [],
      dramaAssets: normalizeDramaAssetLibrary({
        characters: [{
          id: 'char-1',
          kind: 'character',
          name: '导入角色',
          relativePath: 'imports/op-root-0/char.png',
          filePath: 'D:/sender/char.png',
          imageUrl: 'http://asset.localhost/D%3A%2Fsender%2Fchar.png',
          referenceImages: [{
            id: 'ref-1',
            kind: 'primary',
            relativePath: 'imports/op-root-0/char.png',
            filePath: 'D:/sender/char.png',
            imageUrl: 'http://asset.localhost/D%3A%2Fsender%2Fchar.png',
            createdAt: 1,
            updatedAt: 1,
          }],
          createdAt: 1,
          updatedAt: 1,
        }],
      }),
    };

    const serialized = await serializeProjectRecord(record);
    await expect(saveNativeProjectView({
      projectId: initial.project.id,
      expectedProjectEpoch: initial.project.epoch,
      canvasId: canvas.id,
      episodeId: null,
      expectedCanvasEpoch: canvas.epoch,
      expectedCanvasRevision: canvas.revision,
      document: {
        nodes: serialized.nodes as unknown[],
        edges: serialized.edges as unknown[],
        groups: (serialized.groups ?? []) as unknown[],
      },
      shared: { expectedRevisions: { assets: 0 }, patch: { dramaAssets: serialized.dramaAssets } },
    }, { factory })).resolves.toBeDefined();

    const saved = (await readNativeProjectCapture(initial.project.id, { factory }))!;
    const savedNode = saved.aggregate.canvases[0].nodes[0] as { data: Record<string, unknown> };
    expect(savedNode.data.relativePath).toBe('imports/op-root-0/clip.mp4');
    expect(savedNode.data.filePath).toBeUndefined();
    expect(savedNode.data.videoUrl).toBe('imports/op-root-0/clip.mp4');
    expect(savedNode.data.thumbnailUrl).toBeUndefined();
    expect(savedNode.data.videoReferences).toMatchObject([{ kind: 'volcengine-asset', url: 'asset://asset-volc-001' }]);
    const savedChar = saved.aggregate.content.dramaAssets?.characters[0];
    expect(savedChar?.relativePath).toBe('imports/op-root-0/char.png');
    expect(savedChar).not.toHaveProperty('filePath');
    expect(savedChar?.referenceImages?.[0].filePath).toBeUndefined();
  });

  it('新项目节点遮罩与标注使用独立可移植相对路径往返，并在清空后不再复活', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.getProjectDataDir.mockResolvedValue('/project/data');
    mocks.exists.mockResolvedValue(true);

    const record: ProjectSaveData = {
      id: 'native-canvas',
      name: '遮罩标注往返',
      createdAt: 1,
      updatedAt: 2,
      edges: [],
      nodes: [{
        id: 'n-overlay',
        type: 'ai-image',
        data: {
          type: 'ai-image',
          relativePath: 'media/base.png',
          filePath: '/project/data/media/base.png',
          imageUrl: 'asset://localhost/project/data/media/base.png',
          mattingMaskRelativePath: 'media/mask.png',
          mattingMask: 'asset://localhost/project/data/media/mask.png',
          annotationRelativePath: 'media/anno.png',
          annotation: 'asset://localhost/project/data/media/anno.png',
        },
      }],
    };

    const serialized = await serializeProjectRecord(record);
    const savedData = (serialized.nodes as Array<{ data: Record<string, unknown> }>)[0].data;
    expect(savedData).toMatchObject({
      relativePath: 'media/base.png',
      mattingMaskRelativePath: 'media/mask.png',
      mattingMask: 'media/mask.png',
      annotationRelativePath: 'media/anno.png',
      annotation: 'media/anno.png',
    });

    const restored = await restoreProjectRecord(serialized);
    const restoredData = (restored.nodes as Array<{ data: Record<string, unknown> }>)[0].data;
    expect(restoredData).toMatchObject({
      mattingMaskRelativePath: 'media/mask.png',
      mattingMask: 'asset://localhost/project/data/media/mask.png',
      annotationRelativePath: 'media/anno.png',
      annotation: 'asset://localhost/project/data/media/anno.png',
    });

    // 清空遮罩和标注后再次保存，应同步清除独立路径字段，重开后不复活。
    const clearedRecord: ProjectSaveData = {
      ...restored,
      nodes: [{
        ...(restored.nodes as Array<Record<string, unknown>>)[0],
        data: {
          ...restoredData,
          mattingMask: undefined,
          annotation: undefined,
        },
      }],
    };
    const clearedSerialized = await serializeProjectRecord(clearedRecord);
    const clearedData = (clearedSerialized.nodes as Array<{ data: Record<string, unknown> }>)[0].data;
    expect(clearedData.mattingMask).toBeUndefined();
    expect(clearedData.mattingMaskRelativePath).toBeUndefined();
    expect(clearedData.annotation).toBeUndefined();
    expect(clearedData.annotationRelativePath).toBeUndefined();
  });

  registerInlineMediaTests(mocks, projectLoadHarness);

  it('persists the last successfully opened project in metadata', async () => {
    const projectId = `project-active-${Date.now()}`;

    await setLastActiveProjectId(projectId);

    await expect(getLastActiveProjectId()).resolves.toBe(projectId);
  });
});
