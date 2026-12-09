import { expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { getProjectById, saveProjectToDb } from '../../../src/services/indexedDbService';
import {
  loadProjectData,
  restoreProjectRecord,
  saveProject,
  serializeProjectRecord,
  type ProjectSaveData,
} from '../../../src/services/storageService';
import type { BaseNodeData } from '../../../src/types';
import type { ProjectArchiveBusinessV4 } from '../../../src/types/projectArchiveV4';
import type { ProjectExchangeMedia } from '../../../src/types/projectExchange';
import * as nativeProjectRepository from '../../../src/services/indexedDb/nativeProjectRepository';
import { createNativeProject, readNativeProjectCapture, saveNativeProjectView } from '../../../src/services/indexedDb/nativeProjectRepository';
import { buildProjectExchangeSnapshotV2, projectArchivePayloadFromSnapshotV2 } from '../../../src/services/projectTransfer/projectArchiveV4';
import { buildProjectExchangeBundleV2, createProjectExchangeRevisionV2 } from '../../../src/services/projectTransfer/projectExchangeV2Format';
import { materializeProjectModelArchiveBusiness } from '../../../src/services/projectTransfer/projectModelArchiveService';
import type { ProjectLoadMocks } from '../storageServiceProjectLoad.test';

export function registerInlineMediaTests(mocks: ProjectLoadMocks) {
  it('moves legacy inline generated media to a project file before saving', async () => {
    mocks.exists.mockResolvedValueOnce(false).mockResolvedValue(true);
    mocks.identifyAsset.mockImplementation(async (path: string) => ({
      assetId: 'asset-generated',
      relativePath: path.split('/').pop(),
    }));
    const projectId = `project-inline-${Date.now()}`;
    const inline = 'data:image/png;base64,AQID';

    await saveProject({
      id: projectId,
      name: 'Inline media migration',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'image-node',
        data: {
          type: 'ai-image',
          label: '自定义接口图片',
          imageUrl: inline,
          sourceUrl: inline,
          thumbnailUrl: inline,
          output: inline,
        },
      }],
      edges: [],
    });

    const writtenPath = mocks.writeFile.mock.calls[0][0] as string;
    expect(writtenPath).toMatch(/^\/project\/data\/embedded-image-[a-f0-9]{20}\.png$/);
    expect(mocks.writeFile).toHaveBeenCalledWith(writtenPath, new Uint8Array([1, 2, 3]));
    const record = await getProjectById(projectId) as { nodes: Array<{ data: Record<string, unknown> }> };
    expect(record.nodes[0].data).toMatchObject({
      assetId: 'asset-generated',
      relativePath: writtenPath.split('/').pop(),
      imageUrl: `asset://localhost${writtenPath}`,
      sourceUrl: `asset://localhost${writtenPath}`,
      thumbnailUrl: `asset://localhost${writtenPath}`,
      output: `asset://localhost${writtenPath}`,
    });
    expect(record.nodes[0].data).not.toHaveProperty('filePath');
    expect(JSON.stringify(record.nodes[0])).not.toContain('data:image');
  });

  it.each(['native', 'legacy'] as const)('marks %s inline-mask materialization for directory refresh without making a new autosave input', async (kind) => {
    const sha256 = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81';
    mocks.notifyProjectDiskChanged.mockClear();
    mocks.getNativeProjectOwner.mockReturnValue(kind === 'native' ? 'native-owner' : undefined);
    mocks.invoke.mockResolvedValue({ relativePath: `media/${sha256}.png`, sha256, bytes: 3, mimeType: 'image/png' });
    mocks.exists.mockResolvedValue(false);
    const record: ProjectSaveData = { id: 'mask-project', name: '遮罩物化', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'source', data: { type: 'ai-image', imageUrl: 'https://example.invalid/source.png', mattingMask: 'data:image/png;base64,AQID' } }] };
    await serializeProjectRecord(record);
    mocks.exists.mockResolvedValue(true);
    await serializeProjectRecord(record);
    expect(mocks.notifyProjectDiskChanged.mock.calls).toEqual(Array.from({ length: kind === 'native' ? 2 : 1 }, () => [
      { source: 'save-materialization', projectId: record.id },
    ]));
    expect(record.nodes).toMatchObject([{ data: { mattingMask: 'data:image/png;base64,AQID' } }]);
  });

  it('原生遮罩往返分别绑定主根和子根，暂缺保留原引用，显式清除不会复活', async () => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111';
    const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-33333333-3333-4333-8333-333333333333';
    const child = 'r2-44444444-4444-4444-8444-444444444444';
    const sha256 = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81';
    const maskPath = `media/${sha256}.png`;
    const childDir = `/project/data/roots/${child}`;
    const imageUrl = `asset://localhost${childDir}/image.png`;
    const annotation = `asset://localhost${childDir}/annotation.png`;
    const maskUrl = `asset://localhost/project/data/${maskPath}`;
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary,
      storageBindings: [primary, child].map((rootRef) => ({ rootRef })) }, canvas: { id: canvasId, storageRootRef: child } });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'resolve_native_project_media_subroot') return childDir;
      if (command === 'write_native_project_media') return { relativePath: maskPath, sha256, bytes: 3, mimeType: 'image/png' };
      throw new Error(`Unexpected command: ${command}`);
    });
    const record: ProjectSaveData = { id: canvasId, name: '原生遮罩', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'result', data: { type: 'ai-image', relativePath: 'image.png', imageUrl,
        mattingMask: 'data:image/png;base64,AQID', annotation } }] };
    const before = structuredClone(record);

    const saved = await serializeProjectRecord(record);
    expect(saved.nodes).toMatchObject([{ data: { imageUrl: 'image.png', relativePath: 'image.png',
      mattingMask: { relativePath: maskPath, storageRootRef: primary },
      annotation: { relativePath: 'annotation.png', storageRootRef: child } } }]);
    expect(JSON.stringify(saved.nodes)).not.toMatch(/data:image|asset:|\/project\/data/);
    expect(record).toEqual(before);
    const restored = await restoreProjectRecord(saved);
    expect(restored.nodes).toMatchObject([{ data: { imageUrl, mattingMask: maskUrl, annotation } }]);
    expect((await serializeProjectRecord(restored)).nodes).toEqual(saved.nodes);

    mocks.exists.mockImplementation(async (path: string) => path !== `/project/data/${maskPath}`);
    const missing = await restoreProjectRecord(saved);
    expect(missing.nodes).toMatchObject([{ data: { imageUrl, mattingMask: '', annotation } }]);
    expect((await serializeProjectRecord(missing)).nodes).toEqual(saved.nodes);
    expect((await serializeProjectRecord(restored)).nodes).toEqual(saved.nodes);

    const [{ data }] = missing.nodes as Array<{ data: BaseNodeData }>;
    delete data.mattingMask;
    const cleared = await serializeProjectRecord(missing);
    expect(cleared.nodes).toMatchObject([{ data: { annotation: { relativePath: 'annotation.png', storageRootRef: child } } }]);
    expect((cleared.nodes as Array<{ data: BaseNodeData }>)[0].data).not.toHaveProperty('mattingMask');
    expect((await restoreProjectRecord(cleared)).nodes).toMatchObject([{ data: { imageUrl, annotation } }]);

    const archive: ProjectArchiveBusinessV4 = {
      project: { id: owner, name: '原生遮罩', kind: 'standalone', standaloneCanvasId: canvasId,
        storageRoots: [{ id: primary, role: 'shared' }, { id: child, role: 'canvas' }] },
      episodes: [], contents: { project: { projectId: owner, data: {} }, episodes: [] },
      canvases: [{ id: canvasId, projectId: owner, episodeId: null, storageRootRef: child,
        nodes: saved.nodes as ProjectArchiveBusinessV4['canvases'][number]['nodes'], edges: [], groups: [] }],
    };
    const files = [{ id: 'image', rootRef: child, relativePath: 'image.png', mediaId: 'image-bytes' },
      { id: 'mask', rootRef: primary, relativePath: maskPath, mediaId: 'mask-bytes' },
      { id: 'annotation', rootRef: child, relativePath: 'annotation.png', mediaId: 'annotation-bytes' }];
    const media: ProjectExchangeMedia[] = files.map(({ mediaId }, index) => ({
      id: mediaId, kind: 'image', extension: 'png', bytes: 3,
      sha256: mediaId === 'mask-bytes' ? sha256 : (index + 1).toString().repeat(64),
    }));
    const snapshot = buildProjectExchangeSnapshotV2(archive, 'overlays-lineage', media, files);
    const target = 'p2-55555555-5555-4555-8555-555555555555';
    const imported = await materializeProjectModelArchiveBusiness(projectArchivePayloadFromSnapshotV2(snapshot), snapshot,
      null, target, 'overlays-import', undefined, { folderName: `project-${target}`,
        allocateId: (kind) => `${kind === 'canvas' ? 'c2' : kind === 'episode' ? 'e2' : 'r2'}-${crypto.randomUUID()}` });
    const importedCanvas = imported.aggregate.canvases[0];
    const relativeFile = (id: string) => imported.fileBindings.find((binding) => binding.id === id)!.localRelativePath;
    const recipient = '/recipient/project';
    const recipientChildDir = `${recipient}/roots/${importedCanvas.storageRootRef}`;
    mocks.getNativeProjectOwner.mockReturnValue(target);
    mocks.getProjectDataDir.mockResolvedValue(recipient);
    mocks.nativeSelection.mockResolvedValue({ project: imported.aggregate.project, canvas: importedCanvas });
    mocks.exists.mockResolvedValue(true);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'resolve_native_project_media_subroot') return recipientChildDir;
      throw new Error(`Unexpected command: ${command}`);
    });
    const received = await restoreProjectRecord({ ...record, id: importedCanvas.id, nodes: importedCanvas.nodes });
    expect(received.nodes).toMatchObject([{ data: {
      imageUrl: `asset://localhost${recipientChildDir}/${relativeFile('image')}`,
      mattingMask: `asset://localhost${recipient}/${relativeFile('mask')}`,
      annotation: `asset://localhost${recipientChildDir}/${relativeFile('annotation')}`,
    } }]);
    expect((await serializeProjectRecord(received)).nodes).toEqual(importedCanvas.nodes);

    // 旧客户端曾保存原机地址。只有包内绑定和收件方实物同时核验通过才能恢复。
    const head = await createProjectExchangeRevisionV2(snapshot);
    const bundle = await buildProjectExchangeBundleV2({ packageId: 'overlay-package', head });
    const savedCapture = vi.spyOn(nativeProjectRepository, 'readNativeProjectCapture').mockResolvedValue({
      aggregate: { ...imported.aggregate, canvas: importedCanvas }, changeRevision: 0, includesHistory: false,
      exchange: { lineageId: snapshot.lineageId, localHead: bundle.head, stateVersion: 1, bundle,
        identities: imported.identities, fileBindings: imported.fileBindings, published: [] },
    });
    const legacyNodes = structuredClone(importedCanvas.nodes) as Array<{ data: BaseNodeData }>;
    legacyNodes[0].data.mattingMask = maskUrl;
    let receivedDigest = sha256;
    mocks.exists.mockClear();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'resolve_native_project_media_subroot') return recipientChildDir;
      if (command === 'inspect_project_archive_assets') return [{ path: relativeFile('mask'), sha256: receivedDigest, bytes: 3 }];
      throw new Error(`Unexpected command: ${command}`);
    });
    try {
      const legacy = { ...record, id: importedCanvas.id, nodes: legacyNodes };
      const repaired = await restoreProjectRecord(legacy);
      expect(repaired.nodes).toMatchObject([{ data: { mattingMask: `asset://localhost${recipient}/${relativeFile('mask')}` } }]);
      expect((await serializeProjectRecord(repaired)).nodes).toEqual(importedCanvas.nodes);
      receivedDigest = 'f'.repeat(64);
      expect((await restoreProjectRecord(legacy)).nodes).toMatchObject([{ data: { mattingMask: '',
        __nativeImageOverlayReferences: { mattingMask: { unavailable: true, fileName: `${sha256}.png` } } } }]);
      expect(mocks.invoke).toHaveBeenCalledWith('inspect_project_archive_assets', { assetsDir: recipient, selectedPaths: [relativeFile('mask')] });
      expect(mocks.exists).not.toHaveBeenCalledWith(`/project/data/${maskPath}`);
    } finally { savedCapture.mockRestore(); }
  });

  it('原生遮罩往返不读取未绑定的旧本机地址或当前项目同名文件', async () => {
    const owner = 'p2-11111111-1111-4111-8111-111111111111';
    const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-33333333-3333-4333-8333-333333333333';
    mocks.getNativeProjectOwner.mockReturnValue(owner);
    mocks.nativeSelection.mockResolvedValue({ project: { id: owner, storageRootRef: primary,
      storageBindings: [{ rootRef: primary }] }, canvas: { id: canvasId, storageRootRef: primary } });
    mocks.exists.mockClear();
    const record: ProjectSaveData = { id: canvasId, name: '旧原生遮罩', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'result', data: { type: 'ai-image', imageUrl: 'https://example.invalid/source.png',
        mattingMask: 'asset://localhost/another/project/mask.png' } }] };

    const restored = await restoreProjectRecord(record);
    expect(restored.nodes).toMatchObject([{ data: { mattingMask: '',
      __nativeImageOverlayReferences: { mattingMask: { unavailable: true, fileName: 'mask.png' } } } }]);
    expect((await serializeProjectRecord(restored)).nodes).toEqual([{ id: 'result', data: { type: 'ai-image',
      imageUrl: 'https://example.invalid/source.png', mattingMask: { unavailable: true, fileName: 'mask.png' } } }]);
    expect(mocks.exists).not.toHaveBeenCalledWith('/another/project/mask.png');
    expect(mocks.exists).not.toHaveBeenCalledWith('/project/data/mask.png');
    expect(mocks.copyFileToProjectData).not.toHaveBeenCalled();
  });

  it('新项目扩图垫图独立落盘并可保存重开，不替换结果媒体或增加素材节点', async () => {
    const factory = new IDBFactory();
    const initial = await createNativeProject({ name: '扩图垫图',
      projectId: 'p2-11111111-1111-4111-8111-111111111111', canvasId: 'c2-22222222-2222-4222-8222-222222222222' }, { factory });
    const sha256 = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81';
    const relativePath = `media/${sha256}.png`;
    mocks.getNativeProjectOwner.mockReturnValue(initial.project.id);
    mocks.nativeSelection.mockResolvedValue({ project: initial.project, canvas: initial.canvas });
    mocks.invoke.mockResolvedValue({ relativePath, sha256, bytes: 3, mimeType: 'image/png' });
    mocks.identifyAsset.mockImplementation(async (path: string) => ({ assetId: 'asset-outpaint',
      relativePath: path.slice('/project/data/'.length) }));
    const record: ProjectSaveData = { id: initial.canvas!.id, name: '扩图垫图', createdAt: 1, updatedAt: 2, edges: [], groups: [],
      nodes: [{ id: 'result', type: 'ai-image', position: { x: 0, y: 0 }, data: { type: 'ai-image', role: 'generator',
        assetId: 'asset-result', relativePath: 'result.png', imageUrl: 'asset://localhost/project/data/result.png',
        outpaintInput: { url: 'data:image/png;base64,AQID', width: 1024, height: 768 } } }] };
    const original = structuredClone(record);

    const serialized = await serializeProjectRecord(record);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('write_native_project_media', {
      projectId: initial.project.id, mimeType: 'image/png', data: [1, 2, 3],
    });
    expect(serialized.nodes).toMatchObject([{ data: { imageUrl: 'result.png',
      outpaintInput: { assetId: 'asset-outpaint', relativePath, url: relativePath,
        storageRootRef: initial.project.storageRootRef, width: 1024, height: 768 } } }]);
    expect(JSON.stringify(serialized.nodes)).not.toMatch(/data:image|asset:|\/project\/data/);
    expect(record).toEqual(original);
    await saveNativeProjectView({ projectId: initial.project.id, expectedProjectEpoch: initial.project.epoch,
      canvasId: initial.canvas!.id, episodeId: null, expectedCanvasEpoch: initial.canvas!.epoch,
      expectedCanvasRevision: initial.canvas!.revision,
      document: { nodes: serialized.nodes as unknown[], edges: serialized.edges as unknown[], groups: (serialized.groups ?? []) as unknown[] } }, { factory });
    const capture = await readNativeProjectCapture(initial.project.id, { factory });
    const restored = await restoreProjectRecord({ ...serialized, nodes: capture!.aggregate.canvases[0].nodes });
    expect(restored.nodes).toHaveLength(1);
    expect(restored.nodes).toMatchObject([{ data: { imageUrl: 'asset://localhost/project/data/result.png',
      outpaintInput: { assetId: 'asset-outpaint', relativePath,
        url: `asset://localhost/project/data/${relativePath}`, width: 1024, height: 768 } } }]);
    expect(mocks.writeFile).not.toHaveBeenCalled();

    mocks.exists.mockResolvedValue(false);
    const missing = await restoreProjectRecord(serialized);
    expect(missing.nodes).toMatchObject([{ data: { outpaintInput: { assetId: 'asset-outpaint', relativePath,
      url: undefined, width: 1024, height: 768 } } }]);
    expect((await serializeProjectRecord(missing)).nodes).toMatchObject([{ data: { outpaintInput: {
      assetId: 'asset-outpaint', relativePath, url: undefined, width: 1024, height: 768,
    } } }]);
  });

  it('新项目扩图垫图索引失败时拒绝保存本机路径，原输入保留', async () => {
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    const rootRef = 'r2-11111111-1111-4111-8111-111111111111';
    mocks.nativeSelection.mockResolvedValue({ project: { id: 'native-owner', storageRootRef: rootRef, storageBindings: [{ rootRef }] },
      canvas: { id: 'native-canvas', storageRootRef: rootRef } });
    const record: ProjectSaveData = { id: 'native-canvas', name: '扩图', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'result', data: { type: 'ai-image', outpaintInput: {
        url: 'asset://localhost/project/data/padding.png', width: 1024, height: 768,
      } } }] };
    const original = structuredClone(record);
    await expect(serializeProjectRecord(record)).rejects.toThrow('扩图垫图未能保存为项目素材');
    expect(record).toEqual(original);
  });

  it('子根画布扩图新垫图绑定作品主根，已存在子根输入保持独立归属，异常根不回退', async () => {
    const primary = 'r2-11111111-1111-4111-8111-111111111111', child = 'r2-33333333-3333-4333-8333-333333333333';
    const unknown = 'r2-44444444-4444-4444-8444-444444444444';
    const sha256 = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81';
    mocks.getNativeProjectOwner.mockReturnValue('native-owner');
    mocks.nativeSelection.mockResolvedValue({ project: { id: 'native-owner', storageRootRef: primary,
      storageBindings: [{ rootRef: primary }, { rootRef: child }] }, canvas: { id: 'native-canvas', storageRootRef: child } });
    mocks.invoke.mockImplementation(async (command: string) => command === 'resolve_native_project_media_subroot'
      ? `/project/data/roots/${child}` : { relativePath: `media/${sha256}.png`, sha256, bytes: 3, mimeType: 'image/png' });
    mocks.identifyAsset.mockImplementation(async (path: string, options: { rootPath: string }) => ({
      assetId: 'asset-padding', relativePath: path.slice(options.rootPath.length + 1),
    }));
    const record = (outpaintInput: BaseNodeData['outpaintInput']): ProjectSaveData => ({ id: 'native-canvas', name: '子根画布',
      createdAt: 1, updatedAt: 2, edges: [], nodes: [{ id: 'expanded', data: { type: 'ai-image', outpaintInput } }] });
    const fresh = await serializeProjectRecord(record({ url: 'data:image/png;base64,AQID', width: 1024, height: 768 }));
    expect(fresh.nodes).toMatchObject([{ data: { outpaintInput: { relativePath: `media/${sha256}.png`, storageRootRef: primary } } }]);
    expect((await restoreProjectRecord(fresh)).nodes).toMatchObject([{ data: { outpaintInput: {
      url: `asset://localhost/project/data/media/${sha256}.png`, storageRootRef: primary,
    } } }]);

    const existing = await serializeProjectRecord(record({ url: `asset://localhost/project/data/roots/${child}/padding.png`,
      assetId: 'child-padding', relativePath: 'padding.png', storageRootRef: child, width: 1024, height: 768 }));
    expect(existing.nodes).toMatchObject([{ data: { outpaintInput: { assetId: 'child-padding', url: 'padding.png', relativePath: 'padding.png', storageRootRef: child } } }]);
    expect((await restoreProjectRecord(existing)).nodes).toMatchObject([{ data: { outpaintInput: {
      url: `asset://localhost/project/data/roots/${child}/padding.png`, storageRootRef: child,
    } } }]);
    const invalid = record({ url: 'padding.png', relativePath: 'padding.png', storageRootRef: unknown, width: 1024, height: 768 });
    await expect(serializeProjectRecord(invalid)).rejects.toThrow('根不属于该项目');
    expect((await restoreProjectRecord(invalid)).nodes).toMatchObject([{ data: { outpaintInput: { url: undefined, storageRootRef: unknown } } }]);
    expect(mocks.copyFileToProjectData).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('只有扩图垫图含临时媒体且无项目目录时仍拒绝落库', async () => {
    mocks.getProjectDataDir.mockResolvedValue(null);
    const id = `project-outpaint-no-directory-${Date.now()}`;
    await expect(saveProject({ id, name: '扩图', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'result', data: { type: 'ai-image', outpaintInput: {
        url: 'data:image/png;base64,AQID', width: 1024, height: 768,
      } } }],
    })).rejects.toThrow('没有项目目录');
    expect(await getProjectById(id)).toBeUndefined();
  });

  it('creates the project directory before checking or writing inline media', async () => {
    let directoryReady = false;
    mocks.mkdir.mockImplementation(async () => {
      await Promise.resolve();
      directoryReady = true;
    });
    mocks.exists.mockImplementation(async () => {
      if (!directoryReady) throw new Error('project directory is missing');
      return false;
    });
    mocks.writeFile.mockImplementation(async () => {
      if (!directoryReady) throw new Error('project directory is missing');
    });
    const projectId = `project-create-directory-${Date.now()}`;

    await saveProject({
      id: projectId, name: '新项目', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'inline-node', data: { imageUrl: 'data:image/png;base64,AQID' } }],
      edges: [],
    });

    expect(mocks.mkdir).toHaveBeenCalledExactlyOnceWith('/project/data', { recursive: true });
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
    expect(await getProjectById(projectId)).toBeDefined();
  });

  it.each(['mkdir', 'exists'] as const)('preserves the saved project when %s rejects access', async (operation) => {
    const projectId = `project-access-denied-${operation}-${Date.now()}`;
    const original = {
      id: projectId, name: '已保存项目', createdAt: 1, updatedAt: 2,
      nodes: [], edges: [],
    };
    await saveProjectToDb(original);
    const denied = new Error('forbidden path');
    mocks[operation].mockRejectedValue(denied);

    await expect(saveProject({
      ...original, updatedAt: 3,
      nodes: [{ id: 'inline-node', data: { imageUrl: 'data:image/png;base64,AQID' } }],
    })).rejects.toBe(denied);

    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(await getProjectById(projectId)).toMatchObject(original);
  });

  it('automatically migrates inline media when an existing project is loaded', async () => {
    mocks.exists.mockResolvedValueOnce(false).mockResolvedValue(true);
    mocks.identifyAsset.mockImplementation(async (path: string) => ({
      assetId: 'asset-loaded',
      relativePath: path.split('/').pop(),
    }));
    const projectId = `project-inline-load-${Date.now()}`;
    const inline = 'data:video/mp4;base64,AQID';
    await saveProjectToDb({
      id: projectId,
      name: 'Legacy inline video',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'video-node',
        data: {
          type: 'ai-video',
          label: '旧生成视频',
          videoUrl: inline,
          sourceUrl: inline,
          output: inline,
        },
      }],
      edges: [],
    });

    const loaded = await loadProjectData(projectId);
    const stored = await getProjectById(projectId) as { nodes: Array<{ data: Record<string, unknown> }> };

    const writtenPath = mocks.writeFile.mock.calls[0][0] as string;
    expect(writtenPath).toMatch(/^\/project\/data\/embedded-video-[a-f0-9]{20}\.mp4$/);
    expect(mocks.writeFile).toHaveBeenCalledWith(writtenPath, new Uint8Array([1, 2, 3]));
    expect((loaded?.nodes as Array<{ data: Record<string, unknown> }>)[0].data).toMatchObject({
      filePath: writtenPath,
      videoUrl: `asset://localhost${writtenPath}`,
      sourceUrl: `asset://localhost${writtenPath}`,
      output: `asset://localhost${writtenPath}`,
    });
    expect(JSON.stringify(stored.nodes[0])).not.toContain('data:video');
  });

  it('migrates every explicit nested media field and reuses content-addressed files', async () => {
    const existingPaths = new Set<string>();
    mocks.exists.mockImplementation(async (path: string) => existingPaths.has(path));
    mocks.writeFile.mockImplementation(async (path: string) => {
      existingPaths.add(path);
    });
    mocks.identifyAsset.mockImplementation(async (path: string) => ({
      assetId: `asset-${path.split('/').pop()}`,
      relativePath: path.split('/').pop(),
    }));
    const projectId = `project-nested-inline-${Date.now()}`;
    const first = 'data:image/png;base64,AQID';
    const second = 'data:image/png;base64,BAUG';
    const video = 'data:video/mp4;base64,BwgJ';
    const project = {
      id: projectId,
      name: 'Nested inline media',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{
        id: 'nested-node',
        data: {
          type: 'ai-image',
          imageUrl: first,
          filePath: '/project/data/missing.png',
          mattingMask: first,
          annotation: second,
          outpaintInput: { url: second, width: 1024, height: 768 },
          storyboardOverrides: [{ url: first }],
          shotlistRows: [{
            id: 'shot-1',
            shotNo: '1',
            frame: { nodeId: 'source-1', kind: 'image', url: second },
            video: { nodeId: 'video-source', kind: 'video', url: video },
          }],
          videoReferences: [{
            id: 'reference-1',
            url: first,
            kind: 'frame',
            role: 'reference',
          }],
          directorCaptureUrls: [second],
        },
      }],
      edges: [],
      settings: {
        visualStyle: {
          styleReference: { imageUrl: first, fileName: 'style.png' },
        },
      },
    } as Parameters<typeof saveProject>[0];

    await saveProject(project);
    await saveProject(project);

    expect(mocks.writeFile).toHaveBeenCalledTimes(3);
    const record = await getProjectById(projectId) as unknown as {
      nodes: Array<{ data: {
        filePath?: string;
        storyboardOverrides: Array<Record<string, unknown>>;
        outpaintInput: Record<string, unknown>;
        shotlistRows: Array<{ frame: Record<string, unknown>; video: Record<string, unknown> }>;
        videoReferences: Array<{ url: string }>;
        directorCaptureUrls: string[];
      } }>;
      settings: { visualStyle: { styleReference: Record<string, unknown> } };
    };
    expect(JSON.stringify(record)).not.toContain('data:image');
    expect(JSON.stringify(record)).not.toContain('data:video');
    expect(record.nodes[0].data.filePath).not.toBe('/project/data/missing.png');
    expect(record.nodes[0].data.outpaintInput).toMatchObject({ assetId: expect.any(String),
      relativePath: expect.stringMatching(/^embedded-image-/),
      url: expect.stringMatching(/^asset:\/\/localhost\/project\/data\/embedded-image-/), width: 1024, height: 768 });
    expect(record.nodes[0].data.storyboardOverrides[0]).toEqual(expect.objectContaining({
      assetId: expect.any(String),
      relativePath: expect.stringMatching(/^embedded-image-/),
      url: expect.stringMatching(/^asset:\/\/localhost\/project\/data\/embedded-image-/),
    }));
    expect(record.nodes[0].data.shotlistRows[0].frame).toEqual(expect.objectContaining({
      assetId: expect.any(String),
      relativePath: expect.stringMatching(/^embedded-image-/),
    }));
    expect(record.nodes[0].data.shotlistRows[0].video).toMatchObject({
      nodeId: 'video-source', kind: 'video', assetId: expect.any(String),
      relativePath: expect.stringMatching(/^embedded-video-/),
    });
    expect(record.nodes[0].data.shotlistRows[0].video).not.toHaveProperty('filePath');
    expect(record.nodes[0].data.videoReferences[0].url)
      .toMatch(/^asset:\/\/localhost\/project\/data\/embedded-image-/);
    expect(record.nodes[0].data.directorCaptureUrls[0])
      .toMatch(/^asset:\/\/localhost\/project\/data\/embedded-image-/);
    expect(record.settings.visualStyle.styleReference).toEqual(expect.objectContaining({
      assetId: expect.any(String),
      relativePath: expect.stringMatching(/^embedded-image-/),
    }));
  });

  it('refuses to persist inline media when no project directory is available', async () => {
    mocks.getProjectDataDir.mockResolvedValue(null);
    const projectId = `project-no-directory-${Date.now()}`;

    await expect(saveProject({
      id: projectId,
      name: 'No directory',
      createdAt: 1,
      updatedAt: 2,
      nodes: [{ id: 'inline-node', data: { imageUrl: 'data:image/png;base64,AQID' } }],
      edges: [],
    })).rejects.toThrow('没有项目目录');
    await expect(getProjectById(projectId)).resolves.toBeUndefined();
  });

  it('只有成片快照含临时媒体且无项目目录时拒绝保存', async () => {
    mocks.getProjectDataDir.mockResolvedValue(null);
    const projectId = `project-shot-video-no-directory-${Date.now()}`;
    await expect(saveProject({ id: projectId, name: '临时成片', createdAt: 1, updatedAt: 2, edges: [],
      nodes: [{ id: 'sheet', data: { type: 'ai-shotlist', shotlistRows: [{ id: 'shot-1', shotNo: '1',
        video: { nodeId: 'source', kind: 'video', url: 'data:video/mp4;base64,BwgJ' },
      }] } }],
    })).rejects.toThrow('没有项目目录');
    await expect(getProjectById(projectId)).resolves.toBeUndefined();
  });
}
