import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, access, rename, rmdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';
import { useAppStore } from '../../src/store/useAppStore';

const fixture = vi.hoisted(() => {
  const projectId = 'p2-11111111-1111-4111-8111-111111111111';
  const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
  const rootRef = 'r2-33333333-3333-4333-8333-333333333333';
  const operationId = '44444444-4444-4444-8444-444444444444';
  return { projectId, canvasId, rootRef, operationId, proof: { sha256: 'a'.repeat(64), bytes: 50 },
    current: 'portrait.png', folder: 'Group', directory: 'D:/disposable', paths: [] as string[],
    nativeMove: vi.fn(), writeIntent: vi.fn(), publishProjection: vi.fn(), deleteFiles: vi.fn(async (..._args: unknown[]) => undefined), persisted: [] as Node<BaseNodeData>[],
    content: {} as Record<string, unknown>, otherCanvases: [] as Array<{ id: string; storageRootRef: string; nodes: Node<BaseNodeData>[] }>,
    publishedDramaAssets: undefined as unknown,
    taskStatus: 'delivered', clipboard: false, clearedFolders: [] as string[], sentinelFolders: new Set<string>(), hasSentinel: false,
    registeredIndexId: undefined as string | undefined, clipboardArtifact: '', clipboardOwner: '', clipboardSha: '', clipboardBytes: 0, registration: vi.fn(), fallbackCopy: vi.fn(), denyMove: false, lostMoveReply: false,
    physicalDirectory: undefined as string | undefined };
});
vi.mock('../../src/services/fs/core', async (original) => ({
  ...await original<typeof import('../../src/services/fs/core')>(),
  getProjectDataDir: async () => fixture.directory,
  resolveUniqueDestPath: async (folder: string, basename: string) => folder + '/' + basename,
  notifyProjectDiskChanged: vi.fn(),
}));
vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(),
  getProjectDataDir: async () => fixture.directory,
  getAssetUrlFromPath: async (filePath: string) => 'http://asset.localhost/' + encodeURIComponent(filePath),
  ensureGroupFolder: async (_project: string, folder: string) => {
    const dir = fixture.directory + '/' + folder;
    if (fixture.physicalDirectory) await mkdir(join(fixture.physicalDirectory, folder), { recursive: true });
    return dir;
  },
  moveProjectFileToFolder: fixture.fallbackCopy,
  removeEmptyProjectGroupFolder: vi.fn(async (_dir: string, folder: string) => {
    if (fixture.physicalDirectory) {
      const dir = join(fixture.physicalDirectory, folder);
      const entries = await readdir(dir).catch(() => undefined);
      if (!entries || entries.length) return;
      await rmdir(dir);
      fixture.clearedFolders.push(folder);
      return;
    }
    if (!fixture.hasSentinel && !fixture.sentinelFolders.has(folder) && !fixture.current.startsWith(folder + '/')) fixture.clearedFolders.push(folder);
  }),
  saveDataUrlToProjectData: async () => ({ filePath: fixture.directory + '/' + fixture.current,
    assetUrl: 'http://asset.localhost/' + encodeURIComponent(fixture.directory + '/' + fixture.current) }),
  deleteNodeFiles: fixture.deleteFiles,
}));
vi.mock('@tauri-apps/plugin-fs', async (original) => ({
  ...await original<typeof import('@tauri-apps/plugin-fs')>(),
  exists: async (path: string) => path === fixture.directory + '/' + fixture.current,
}));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(async (_command, args) => {
    if (_command === 'inspect_project_archive_assets') {
      if (fixture.physicalDirectory) {
        const input = await readFile(join(fixture.physicalDirectory, fixture.current));
        return [{ path: fixture.current, sha256: createHash('sha256').update(input).digest('hex'), bytes: input.length }];
      }
      return [{ path: fixture.current, sha256: fixture.clipboardSha, bytes: fixture.clipboardBytes }];
    }
    if (args.action !== 'move' || args.source !== fixture.current || !fixture.paths.includes(args.target))
      throw new Error('not authorized by the prepared fixture');
    if (fixture.denyMove) throw new Error('synthetic occupied destination');
    if (fixture.physicalDirectory) {
      // The fixture's temporary directory has no competing writers. Native
      // atomic NO_REPLACE is independently tested in the Rust suite.
      const source = join(fixture.physicalDirectory, args.source);
      const target = join(fixture.physicalDirectory, args.target);
      if (await access(target).then(() => true, () => false)) throw new Error('occupied destination');
      const input = await readFile(source);
      if (args.bytes !== input.length || args.sha256 !== createHash('sha256').update(input).digest('hex')) throw new Error('wrong bytes');
      await rename(source, target);
    }
    fixture.nativeMove(args.source, args.target);
    fixture.current = args.target;
    if (fixture.lostMoveReply) throw new Error('native caller lost the reply after the verified rename');
  }),
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProjectRepository')>(),
  readNativeProjectSelection: async () => ({ project: { id: fixture.projectId, storageRootRef: fixture.rootRef },
    canvas: { id: fixture.canvasId, storageRootRef: fixture.rootRef } }),
  readNativeProjectCapture: async () => ({ changeRevision: 2, exchange: null, aggregate: {
    project: { id: fixture.projectId, storageRootRef: fixture.rootRef },
    canvases: [{ id: fixture.canvasId, storageRootRef: fixture.rootRef, nodes: fixture.persisted }, ...fixture.otherCanvases],
    content: fixture.content, episodeContents: [],
  } }),
}));
vi.mock('../../src/services/indexedDb/nativeProject/projectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProject/projectRepository')>(),
  withNativeImageMoveFence: async (owner: string, _canvas: string, _revision: number, action: (permit: object) => unknown) =>
    action({ projectId: owner, nonce: 'fake' }),
}));
vi.mock('../../src/services/indexedDb/nativeAssetRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeAssetRepository')>(),
  readNativeAssetsForProject: async () => [],
}));
vi.mock('../../src/services/indexedDb/nativeVideoEditorRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeVideoEditorRepository')>(),
  listNativeVideoEditorProjectsForProject: async () => [],
}));
vi.mock('../../src/services/indexedDb/nativeMediaTaskRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeMediaTaskRepository')>(),
  listNativeMediaTasks: async () => fixture.clipboard ? [] : [{
    operationId: fixture.operationId, status: fixture.taskStatus, canvasId: fixture.canvasId, category: 'image',
    localResult: { storage: 'project-root-image-v1', relativePath: 'portrait.png', ...fixture.proof },
  }],
}));
vi.mock('../../src/services/indexedDb/mediaRelocations', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/mediaRelocations')>(),
  pendingMediaRelocations: async () => [],
  listNamedImagePlacements: async () => fixture.paths.length ? [{ ownerNodeId: fixture.clipboard ? fixture.clipboardOwner : 'owner', rootRef: fixture.rootRef,
    artifactId: fixture.clipboard ? fixture.clipboardArtifact : 'native-media-' + fixture.operationId,
    ...(fixture.clipboard ? { sha256: fixture.clipboardSha, bytes: fixture.clipboardBytes } : fixture.proof), paths: fixture.paths, indexedAssetId: fixture.registeredIndexId }] : [],
  prepareNamedImagePlacement: async (proof: { artifactId: string; ownerNodeId: string; indexedAssetId?: string }, from: string, to: string, register?: boolean | 'manual') => {
    if (register) { fixture.registeredIndexId = proof.indexedAssetId; fixture.clipboardArtifact = proof.artifactId; fixture.clipboardOwner = proof.ownerNodeId; fixture.registration(register); }
    fixture.writeIntent(from, to); fixture.paths = [...new Set([...fixture.paths, from, to])];
  },
}));
vi.mock('../../src/services/ai/nativeMedia/nativeMediaDisplay', async (original) => ({
  ...await original<typeof import('../../src/services/ai/nativeMedia/nativeMediaDisplay')>(),
  createNativeMediaDisplayResolver: () => ({ rootImage: async () => ({ relativePath: fixture.current,
    filePath: fixture.directory + '/' + fixture.current, url: 'http://asset.localhost/' + encodeURIComponent(fixture.directory + '/' + fixture.current) }) }),
}));
vi.mock('../../src/store/store.projects', async (original) => ({
  ...await original<typeof import('../../src/store/store.projects')>(),
  saveNamedImageMoveProjection: async (_get: unknown, _permit: unknown, nodes: Node<BaseNodeData>[], check: () => void, dramaAssets?: unknown) => {
    check(); fixture.publishProjection(nodes, dramaAssets);
    fixture.persisted = nodes;
    if (dramaAssets !== undefined) {
      fixture.publishedDramaAssets = dramaAssets;
      fixture.content = { ...fixture.content, dramaAssets };
    }
    return 3;
  },
}));

it('moves an ordinary indexed source while keeping the existing asset ID', async () => {
  const source = await setupOrdinaryLegacy();
  const assetId = '12345678-1234-4234-8234-123456789012';
  const { putAssetIndexes, deleteImportedAssetIndexes } = await import('../../src/services/indexedDbService');
  const assetPath = fixture.directory + '/portrait.png';
  await putAssetIndexes([{ assetId, path: assetPath, rootPath: fixture.directory,
    relativePath: 'portrait.png', projectId: fixture.canvasId, source: 'project', size: fixture.proof.bytes,
    fingerprint: '50:1', mtimeMs: 1, updatedAt: 1, status: 'online' }]);
  try {
    const indexed = { ...source, data: { ...source.data, assetId } };
    useAppStore.setState((state) => ({ nodes: state.nodes.map((node) => node.id === source.id ? indexed : node) }));
    fixture.persisted = fixture.persisted.map((node) => node.id === source.id ? indexed : node);
    useAppStore.getState().groupSelectedNodes();
    const folder = useAppStore.getState().groups[0].name;
    await vi.waitFor(() => expect(fixture.current).toBe(folder + '/portrait.png'));
    expect(useAppStore.getState().nodes.find((node) => node.id === source.id)?.data.assetId).toBe(assetId);
    useAppStore.getState().ungroupSelectedNodes();
    await vi.waitFor(() => expect(fixture.current).toBe('portrait.png'));
    expect(fixture.nativeMove).toHaveBeenCalledTimes(2);
    expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  } finally {
    await deleteImportedAssetIndexes([{ assetId, path: assetPath }]);
  }
});

let old: ReturnType<typeof useAppStore.getState>;
const portrait = (id = 'owner'): Node<BaseNodeData> => ({ id, type: 'ai-image', position: { x: 0, y: 0 },
  data: { type: 'ai-image', status: 'success', label: 'portrait', filePath: fixture.directory + '/portrait.png',
    relativePath: 'portrait.png', storageRootRef: fixture.rootRef, nativeRootImage: fixture.proof,
    artifactId: 'native-media-' + fixture.operationId } });
beforeEach(() => {
  old = useAppStore.getState();
  fixture.current = 'portrait.png';
  fixture.folder = 'Group';
  fixture.paths = []; fixture.registeredIndexId = undefined;
  fixture.taskStatus = 'delivered';
  fixture.clipboard = false; fixture.physicalDirectory = undefined; fixture.directory = 'D:/disposable'; fixture.hasSentinel = false; fixture.clearedFolders = []; fixture.sentinelFolders.clear();
  fixture.nativeMove.mockReset(); fixture.registration.mockReset(); fixture.fallbackCopy.mockReset(); fixture.denyMove = false; fixture.lostMoveReply = false; fixture.writeIntent.mockReset(); fixture.publishProjection.mockReset(); fixture.deleteFiles.mockClear();
  fixture.persisted = [portrait()];
  fixture.content = {}; fixture.otherCanvases = []; fixture.publishedDramaAssets = undefined;
  useAppStore.setState({ projectLoadStatus: 'ready', currentProjectId: fixture.canvasId, nodes: [portrait()], groups: [],
    history: [], projectExecutionContext: { kind: 'canvas', modelGeneration: 1, schemaVersion: 2,
      projectId: fixture.projectId, canvasId: fixture.canvasId, projectEpoch: 0, canvasEpoch: 0, episodeId: null,
      runtimeEpoch: 'old', canvasRevision: old.getCurrentRevision() } });
});
afterEach(async () => {
  await vi.waitFor(() => useAppStore.setState(old, true));
  vi.unstubAllGlobals();
});
const place = (grouped: boolean) => {
  useAppStore.setState((state) => ({ groups: grouped ? [{ id: 'group', name: fixture.folder, color: '#000000', createdAt: 0, nodeIds: ['owner'] }] : [],
    nodes: state.nodes.map((node) => node.id === 'owner' ? { ...node, parentId: grouped ? 'group' : undefined } : node) }));
};

it('uses one canonical Windows location through group and ungroup and never updates an old receipt', async () => {
  place(true);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('Group/portrait.png');
  expect(fixture.writeIntent).toHaveBeenCalledBefore(fixture.nativeMove);
  expect(fixture.nativeMove).toHaveBeenCalledBefore(fixture.publishProjection);
  expect(useAppStore.getState().nodes[0].data.relativePath).toBe('Group/portrait.png');
  place(false);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('portrait.png');
  expect(fixture.nativeMove.mock.calls).toEqual([['portrait.png', 'Group/portrait.png'], ['Group/portrait.png', 'portrait.png']]);
});

it('leaves visual group membership without a disk move when a live or undo-only node still references the source', async () => {
  place(true);
  useAppStore.setState({ history: [{ nodes: [portrait('other-node')], edges: [], groups: [] }] });
  await useAppStore.getState().syncGroupFiles();
  expect(useAppStore.getState().nodes[0].parentId).toBe('group');
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  expect(fixture.current).toBe('portrait.png');
});

it('returns the exact original file on a failed owner save without publishing a stale projection', async () => {
  fixture.folder = 'Retry';
  place(true);
  fixture.publishProjection.mockImplementationOnce(() => { throw new Error('synthetic failed write'); });
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.nativeMove.mock.calls).toEqual([['portrait.png', 'Retry/portrait.png'], ['Retry/portrait.png', 'portrait.png']]);
  expect(fixture.current).toBe('portrait.png');
  expect(useAppStore.getState().nodes[0].data.relativePath).toBe('portrait.png');
  expect(useAppStore.getState().nodes[0].parentId).toBe('group');
});

it('deletes the generated node without sending its single file to the physical delete queue', async () => {
  await useAppStore.getState().deleteNodesBatch(['owner']);
  expect(useAppStore.getState().nodes.some((node) => node.id === 'owner')).toBe(false);
  expect(fixture.deleteFiles).toHaveBeenCalled();
  expect(fixture.deleteFiles.mock.calls[0]?.[0]).toEqual([]);
  expect(fixture.current).toBe('portrait.png');
});

it.each([false, true])('pastes PNG via actual clipboard handler, ungroups once, and preserves an unrelated file: %s', async (sentinel) => {
  fixture.clipboard = true; fixture.hasSentinel = sentinel; fixture.current = 'fresh-paste.png';
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=';
  const png = Buffer.from(base64, 'base64');
  fixture.clipboardSha = createHash('sha256').update(png).digest('hex');
  fixture.clipboardBytes = png.byteLength;
  vi.stubGlobal('FileReader', class {
    result: string | null = null;
    onload: (() => void) | null = null;
    onloadend: (() => void) | null = null;
    readAsDataURL() {
      this.result = 'data:image/png;base64,' + base64;
      queueMicrotask(() => { this.onload?.(); this.onloadend?.(); });
    }
  });
  vi.stubGlobal('Image', class {
    naturalWidth = 1; naturalHeight = 1; onload: (() => void) | null = null;
    set src(_value: string) { queueMicrotask(() => this.onload?.()); }
  });
  const state = useAppStore.getState();
  useAppStore.setState({ nodes: [], projectWorkspaceView: 'canvas' });
  await state.pasteExternalFromDataTransfer({
    files: [new File([Uint8Array.from(png)], 'synthetic.png', { type: 'image/png' })], items: [],
    types: ['Files'], getData: () => '',
  }, { x: 0, y: 0 });
  const [node] = useAppStore.getState().nodes;
  expect(node.data.artifactId).toMatch(/^native-clipboard-image-/);
  expect(node.data.nativeRootImage).toEqual({ sha256: fixture.clipboardSha, bytes: png.byteLength });
  expect(fixture.clipboardOwner).toBe(node.id);
  const folder = sentinel ? 'Sentinel' : 'Clipboard';
  useAppStore.setState({ nodes: [{ ...node, parentId: 'paste-group' }],
    groups: [{ id: 'paste-group', name: folder, color: '#000000', createdAt: 0, nodeIds: [node.id] }],
    selectedNodeIds: [node.id], saveCurrentProjectSilent: async () => fixture.canvasId });
  fixture.persisted = [node];
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe(folder + '/fresh-paste.png');
  useAppStore.getState().ungroupSelectedNodes();
  await useAppStore.getState().syncGroupFiles();
  await vi.waitFor(() => expect(fixture.current).toBe('fresh-paste.png'));
  expect(fixture.nativeMove.mock.calls).toEqual([['fresh-paste.png', folder + '/fresh-paste.png'],
    [folder + '/fresh-paste.png', 'fresh-paste.png']]);
  expect(useAppStore.getState().nodes[0].data.filePath).toBe(fixture.directory + '/fresh-paste.png');
  await vi.waitFor(() => expect(fixture.clearedFolders).toEqual(sentinel ? [] : [folder]));
  if (!sentinel) {
    await expect(useAppStore.getState().undo()).resolves.toBe(true);
    await useAppStore.getState().syncGroupFiles();
    await vi.waitFor(() => expect(fixture.current).toBe(folder + '/fresh-paste.png'));
    await expect(useAppStore.getState().redo()).resolves.toBe(true);
    await useAppStore.getState().syncGroupFiles();
    await vi.waitFor(() => expect(fixture.current).toBe('fresh-paste.png'));
    expect(fixture.nativeMove.mock.calls).toHaveLength(4);
    expect(useAppStore.getState().nodes[0].data.artifactId).toBe(node.data.artifactId);
  }
});

it.each(['/home/user/项目', '/Users/Author/My Project', '//server/share/项目'])(
  'adopts and moves a verified image inside %s without fallback copying', async (directory) => {
    fixture.directory = directory;
    const source = await setupOrdinaryLegacy();
    await expect(useAppStore.getState().enableSingleFileGrouping(source.id, source.data.filePath!)).resolves.toBe(true);
    place(true);
    await useAppStore.getState().syncGroupFiles();
    expect(fixture.current).toBe('Group/portrait.png');
    place(false);
    await useAppStore.getState().syncGroupFiles();
    expect(fixture.current).toBe('portrait.png');
    expect(fixture.nativeMove).toHaveBeenCalledTimes(2);
    expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  },
);

it.each(['/home/user/PROJECT', '/home/user/project-copy', 'relative'])(
  'rejects adoption from a separate or relative directory %s', async (directory) => {
    fixture.directory = directory;
    const source = await setupOrdinaryLegacy();
    fixture.directory = '/home/user/project';
    await expect(useAppStore.getState().enableSingleFileGrouping(source.id, source.data.filePath!)).resolves.toBe(false);
    expect(fixture.registration).not.toHaveBeenCalled();
    expect(fixture.nativeMove).not.toHaveBeenCalled();
  },
);

it('opts in the exact old linked node only and upgrades its own undo snapshots before subsequent grouping', async () => {
  fixture.clipboard = true; fixture.clipboardSha = fixture.proof.sha256; fixture.clipboardBytes = fixture.proof.bytes;
  fixture.folder = 'Manual-Group';
  const oldNode = portrait();
  const { artifactId: _artifact, nativeRootImage: _proof, ...legacy } = oldNode.data;
  const source = { ...oldNode, data: { ...legacy, role: 'source' as const, fileName: 'portrait.png', label: 'portrait.png' } };
  fixture.persisted = [source];
  useAppStore.setState({ nodes: [source], history: [{ nodes: [source], edges: [], groups: [] }], historyIndex: 0 });
  await expect(useAppStore.getState().enableSingleFileGrouping(source.id, fixture.directory + '/other.png')).resolves.toBe(false);
  expect(fixture.registration).not.toHaveBeenCalled();
  await expect(useAppStore.getState().enableSingleFileGrouping(source.id, source.data.filePath!)).resolves.toBe(true);
  expect(fixture.registration).toHaveBeenCalledExactlyOnceWith('manual');
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  const owner = useAppStore.getState().nodes[0];
  expect(owner.data.artifactId).toMatch(/^native-manual-image-/);
  expect(useAppStore.getState().history[0].nodes[0].data.artifactId).toBe(owner.data.artifactId);
  place(true);
  useAppStore.setState({ selectedNodeIds: [source.id], saveCurrentProjectSilent: async () => fixture.canvasId });
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('Manual-Group/portrait.png');
  useAppStore.getState().ungroupSelectedNodes();
  await useAppStore.getState().syncGroupFiles();
  await vi.waitFor(() => expect(fixture.current).toBe('portrait.png'));
  expect(fixture.nativeMove.mock.calls).toEqual([['portrait.png', 'Manual-Group/portrait.png'], ['Manual-Group/portrait.png', 'portrait.png']]);
});

it('does not adopt an old bare image if a different node still has it in an undo snapshot', async () => {
  fixture.clipboard = true; fixture.clipboardSha = fixture.proof.sha256; fixture.clipboardBytes = fixture.proof.bytes;
  const oldNode = portrait();
  const { artifactId: _artifact, nativeRootImage: _proof, ...legacy } = oldNode.data;
  const source = { ...oldNode, data: { ...legacy, role: 'source' as const, fileName: 'portrait.png', label: 'portrait.png' } };
  fixture.persisted = [source];
  useAppStore.setState({ nodes: [source], history: [{ nodes: [{ ...source, id: 'other-live-bare' }], edges: [], groups: [] }] });
  await expect(useAppStore.getState().enableSingleFileGrouping(source.id, source.data.filePath!)).resolves.toBe(false);
  expect(fixture.registration).not.toHaveBeenCalled();
  expect(fixture.nativeMove).not.toHaveBeenCalled();
});

async function setupOrdinaryLegacy() {
  fixture.clipboard = true; fixture.clipboardSha = fixture.proof.sha256; fixture.clipboardBytes = fixture.proof.bytes;
  const oldNode = portrait();
  const { artifactId: _artifact, nativeRootImage: _proof, ...legacy } = oldNode.data;
  const source = { ...oldNode, data: { ...legacy, role: 'source' as const, fileName: 'portrait.png', label: 'portrait.png' } };
  const companion: Node<BaseNodeData> = { id: 'benchmark-text', type: 'ai-text', position: { x: 300, y: 0 },
    data: { type: 'ai-text', label: 'fixture', status: 'success' } };
  fixture.persisted = [source, companion];
  useAppStore.setState({ nodes: [source, companion], history: [], historyIndex: -1,
    selectedNodeIds: [source.id, companion.id], saveCurrentProjectSilent: async () => fixture.canvasId });
  return source;
}

it('ordinary group and ungroup adopts a verified old top-level file without the manual button, repeatedly', async () => {
  const source = await setupOrdinaryLegacy();
  let previousFolder: string | undefined;
  for (const sentinel of [true, false]) {
    if (previousFolder) {
      useAppStore.setState({ groups: [{ id: 'reserved-other-group', name: previousFolder, color: '#222222', createdAt: 0, nodeIds: [] }] });
    }
    useAppStore.getState().setSelectedNodeIds([source.id, 'benchmark-text']);
    useAppStore.getState().groupSelectedNodes();
    const folder = useAppStore.getState().groups.find((item) => item.nodeIds.includes(source.id))!.name;
    if (sentinel) fixture.sentinelFolders.add(folder); else expect(folder).not.toBe(previousFolder);
    await vi.waitFor(() => expect(fixture.current).toBe(folder + '/portrait.png'));
    useAppStore.getState().ungroupSelectedNodes();
    await vi.waitFor(() => expect(fixture.current).toBe('portrait.png'));
    if (sentinel) {
      previousFolder = folder;
      expect(fixture.clearedFolders).not.toContain(folder);
    } else {
      await vi.waitFor(() => expect(fixture.clearedFolders).toContain(folder));
      expect(fixture.clearedFolders).not.toContain(previousFolder);
    }
  }
  expect(fixture.registration).toHaveBeenCalledTimes(1);
  expect(fixture.nativeMove.mock.calls).toHaveLength(4);
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  expect(fixture.current).toBe('portrait.png');
});

it('projects the unique intended file if native rename completed before the caller saw an error', async () => {
  const source = await setupOrdinaryLegacy();
  fixture.lostMoveReply = true;
  useAppStore.getState().groupSelectedNodes();
  const folder = useAppStore.getState().groups[0].name;
  await vi.waitFor(() => expect(useAppStore.getState().nodes.find((node) => node.id === source.id)?.data.relativePath)
    .toBe(folder + '/portrait.png'));
  useAppStore.getState().ungroupSelectedNodes();
  await vi.waitFor(() => expect(fixture.clearedFolders).toContain(folder));
  expect(fixture.current).toBe('portrait.png');
  expect(fixture.nativeMove).toHaveBeenCalledTimes(2);
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
});

it('does not fall back to copying if a legacy direct registration is refused', async () => {
  const source = await setupOrdinaryLegacy();
  useAppStore.setState({ history: [{ nodes: [{ ...source, id: 'still-used-by-another' }], edges: [], groups: [] }] });
  useAppStore.getState().groupSelectedNodes();
  await useAppStore.getState().syncGroupFiles();
  await vi.waitFor(() => expect(useAppStore.getState().groups).toHaveLength(1));
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  expect(fixture.current).toBe('portrait.png');
});

it('does not copy an indexed native source image during ordinary group or ungroup', async () => {
  const source = await setupOrdinaryLegacy();
  const assetId = '12345678-1234-4234-8234-123456789012';
  const indexed = { ...source, data: { ...source.data, assetId } };
  useAppStore.setState((state) => ({ nodes: state.nodes.map((node) => node.id === source.id ? indexed : node) }));
  fixture.persisted = fixture.persisted.map((node) => node.id === source.id ? indexed : node);
  useAppStore.getState().groupSelectedNodes();
  await useAppStore.getState().syncGroupFiles();
  expect(useAppStore.getState().groups).toHaveLength(1);
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  useAppStore.getState().ungroupSelectedNodes();
  await useAppStore.getState().syncGroupFiles();
  await vi.waitFor(() => expect(useAppStore.getState().groups).toHaveLength(0));
  expect(useAppStore.getState().nodes.find((node) => node.id === source.id)?.data.assetId).toBe(assetId);
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  expect(fixture.current).toBe('portrait.png');
});

it('coalesces direct group followed immediately by ungroup without copying or moving to a stale destination', async () => {
  await setupOrdinaryLegacy();
  const store = useAppStore.getState();
  store.groupSelectedNodes();
  store.ungroupSelectedNodes();
  await vi.waitFor(() => expect(useAppStore.getState().groups).toHaveLength(0));
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('portrait.png');
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
});

it('does not copy after an occupied-destination native refusal on an ordinary group/ungroup', async () => {
  await setupOrdinaryLegacy();
  fixture.denyMove = true;
  fixture.hasSentinel = true;
  useAppStore.getState().groupSelectedNodes();
  await vi.waitFor(() => expect(fixture.registration).toHaveBeenCalledOnce());
  await useAppStore.getState().syncGroupFiles();
  await vi.waitFor(() => expect(useAppStore.getState().nodes.some((node) => typeof node.data.artifactId === 'string' && node.data.artifactId.startsWith('native-manual-image-'))).toBe(true));
  useAppStore.getState().ungroupSelectedNodes();
  await vi.waitFor(() => expect(useAppStore.getState().groups).toHaveLength(0));
  expect(fixture.current).toBe('portrait.png');
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  expect(fixture.clearedFolders).toEqual([]);
});

it('drops a legacy grouping intent when the canvas has already switched', async () => {
  await setupOrdinaryLegacy();
  useAppStore.getState().groupSelectedNodes();
  useAppStore.setState({ currentProjectId: 'other-canvas', projectExecutionContext: null });
  await Promise.resolve();
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.registration).not.toHaveBeenCalled();
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  expect(fixture.fallbackCopy).not.toHaveBeenCalled();
});

it('moves one real synthetic PNG into and out of an ordinary group through the Windows path', async () => {
  const temp = tmpdir().replaceAll('\\', '/').replace(/\/+$/, '');
  const directory = (await mkdtemp(join(temp, 'aicanvas-ordinary-source-'))).replaceAll('\\', '/');
  const normal = directory.toLowerCase(), prefix = temp.toLowerCase() + '/aicanvas-ordinary-source-';
  if (!normal.startsWith(prefix) || normal.slice(prefix.length).includes('/')) throw new Error('invalid fixture directory');
  // Keep the Windows path at the app boundary and use the runner's real filesystem in the native stub.
  fixture.physicalDirectory = directory;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
  const origin = directory + '/portrait.png';
  try {
    await writeFile(origin, png);
    await setupOrdinaryLegacy();
    fixture.clipboardSha = createHash('sha256').update(png).digest('hex');
    fixture.clipboardBytes = png.length;
    useAppStore.getState().groupSelectedNodes();
    const folder = useAppStore.getState().groups[0].name, placed = directory + '/' + folder + '/portrait.png';
    await vi.waitFor(() => expect(fixture.current).toBe(folder + '/portrait.png'));
    expect(await readFile(placed)).toEqual(png);
    await expect(access(origin)).rejects.toMatchObject({ code: 'ENOENT' });
    useAppStore.getState().ungroupSelectedNodes();
    await vi.waitFor(async () => expect(await readdir(directory)).toEqual(['portrait.png']));
    expect(await readFile(origin)).toEqual(png);
    expect(fixture.nativeMove.mock.calls).toEqual([['portrait.png', folder + '/portrait.png'], [folder + '/portrait.png', 'portrait.png']]);
    expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  } finally {
    fixture.physicalDirectory = undefined;
    await rm(directory, { recursive: true, force: true });
  }
});

it('moves a generated image bound to project dramaAssets and syncs live and persisted references', async () => {
  const dramaAssets = {
    version: 2 as const,
    characters: [{
      id: 'char-1', kind: 'character' as const, name: '田桂兰', key: '田桂兰', summary: '', visualNotes: '',
      importance: 'main' as const, confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual' as const,
      identity: '', relativePath: 'portrait.png', imageUrl: 'http://asset.localhost/' + encodeURIComponent(fixture.directory + '/portrait.png'),
      primaryReferenceImageId: 'ref-1',
      referenceImages: [{
        id: 'ref-1', kind: 'primary' as const, sourceNodeId: 'owner', prompt: '',
        relativePath: 'portrait.png', filePath: fixture.directory + '/portrait.png',
        imageUrl: 'http://asset.localhost/' + encodeURIComponent(fixture.directory + '/portrait.png'),
        createdAt: 1, updatedAt: 1,
      }],
    }],
    scenes: [],
    props: [],
  };
  fixture.content = { dramaAssets };
  useAppStore.setState({ dramaAssets });
  fixture.folder = '角色定妆';
  place(true);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('角色定妆/portrait.png');
  expect(fixture.nativeMove.mock.calls).toEqual([['portrait.png', '角色定妆/portrait.png']]);
  const updatedChar = useAppStore.getState().dramaAssets.characters[0];
  expect(updatedChar.relativePath).toBe('角色定妆/portrait.png');
  expect(updatedChar.referenceImages?.[0].relativePath).toBe('角色定妆/portrait.png');
  expect(updatedChar.referenceImages?.[0].filePath).toBe(fixture.directory + '/角色定妆/portrait.png');
  expect(fixture.publishedDramaAssets).toEqual(useAppStore.getState().dramaAssets);

  // Move back to root on ungroup and verify references return cleanly
  place(false);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('portrait.png');
  expect(useAppStore.getState().dramaAssets.characters[0].relativePath).toBe('portrait.png');
  expect(useAppStore.getState().dramaAssets.characters[0].referenceImages?.[0].relativePath).toBe('portrait.png');
  expect(fixture.nativeMove).toHaveBeenCalledTimes(2);
});

it('blocks moving an image when dramaAssets holds an unowned reference to it', async () => {
  const dramaAssets = {
    version: 2 as const,
    characters: [{
      id: 'char-other', kind: 'character' as const, name: '其他角色', key: '其他角色', summary: '', visualNotes: '',
      importance: 'main' as const, confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual' as const,
      identity: '', relativePath: 'portrait.png', imageUrl: 'portrait.png',
      primaryReferenceImageId: 'ref-other',
      referenceImages: [{
        id: 'ref-other', kind: 'primary' as const, sourceNodeId: 'another-node', prompt: '',
        relativePath: 'portrait.png', imageUrl: 'portrait.png', createdAt: 1, updatedAt: 1,
      }],
    }],
    scenes: [],
    props: [],
  };
  fixture.content = { dramaAssets };
  useAppStore.setState({ dramaAssets });
  place(true);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.nativeMove).not.toHaveBeenCalled();
  expect(fixture.current).toBe('portrait.png');
});

it('moves a generated image bound to a same-canvas shotlist frame and syncs live nodes and history', async () => {
  const shotlist: Node<BaseNodeData> = {
    id: 'shotlist-1', type: 'ai-shotlist', position: { x: 400, y: 0 },
    data: {
      type: 'ai-shotlist', label: '第1集 分镜表', status: 'idle',
      shotlistRows: [{
        id: 'row-1', shotNo: '1', shotSize: '中景', camera: '固定', content: '镜头一',
        dialogue: '', audio: '', transition: '切', duration: 3, note: '',
        frame: {
          nodeId: 'owner', kind: 'image',
          url: 'http://asset.localhost/' + encodeURIComponent(fixture.directory + '/portrait.png'),
          filePath: fixture.directory + '/portrait.png',
          relativePath: 'portrait.png',
        },
      }],
    },
  };
  fixture.persisted = [portrait(), shotlist];
  useAppStore.setState({
    nodes: [portrait(), shotlist],
    history: [{ nodes: [portrait(), shotlist], edges: [], groups: [] }],
  });
  fixture.folder = '分镜首帧';
  place(true);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.current).toBe('分镜首帧/portrait.png');
  expect(fixture.nativeMove.mock.calls).toEqual([['portrait.png', '分镜首帧/portrait.png']]);
  const liveFrame = useAppStore.getState().nodes.find((node) => node.id === 'shotlist-1')?.data.shotlistRows?.[0].frame;
  expect(liveFrame?.relativePath).toBe('分镜首帧/portrait.png');
  expect(liveFrame?.filePath).toBe(fixture.directory + '/分镜首帧/portrait.png');
  const historyFrame = useAppStore.getState().history[0]?.nodes.find((node) => node.id === 'shotlist-1')?.data.shotlistRows?.[0].frame;
  expect(historyFrame?.relativePath).toBe('分镜首帧/portrait.png');
});

it('blocks moving when referenced by another canvas or by a shotlist frame bound to another node', async () => {
  const wrongShotlist: Node<BaseNodeData> = {
    id: 'shotlist-wrong', type: 'ai-shotlist', position: { x: 400, y: 0 },
    data: {
      type: 'ai-shotlist', label: '分镜表', status: 'idle',
      shotlistRows: [{
        id: 'row-1', shotNo: '1', shotSize: '中景', camera: '固定', content: '镜头一',
        dialogue: '', audio: '', transition: '切', duration: 3, note: '',
        frame: { nodeId: 'different-node', kind: 'image', relativePath: 'portrait.png', filePath: fixture.directory + '/portrait.png' },
      }],
    },
  };
  fixture.persisted = [portrait(), wrongShotlist];
  useAppStore.setState({ nodes: [portrait(), wrongShotlist] });
  place(true);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.nativeMove).not.toHaveBeenCalled();

  // Cross-canvas reference also remains blocked
  fixture.persisted = [portrait()];
  fixture.otherCanvases = [{ id: 'c2-99999999-9999-4999-8999-999999999999', storageRootRef: fixture.rootRef, nodes: [portrait('ep2-node')] }];
  useAppStore.setState({ nodes: [portrait()] });
  place(true);
  await useAppStore.getState().syncGroupFiles();
  expect(fixture.nativeMove).not.toHaveBeenCalled();
});

it('adopts and moves an MCP source-image bound to dramaAssets during sync and unsaved grouping', async () => {
  fixture.clipboard = true; fixture.clipboardSha = fixture.proof.sha256; fixture.clipboardBytes = fixture.proof.bytes;
  const assetId = '22222222-2222-4222-8222-222222222222';
  const assetPath = fixture.directory + '/portrait.png';
  const { putAssetIndexes, deleteImportedAssetIndexes } = await import('../../src/services/indexedDbService');
  await putAssetIndexes([{ assetId, path: assetPath, rootPath: fixture.directory,
    relativePath: 'portrait.png', projectId: fixture.canvasId, source: 'project', size: fixture.proof.bytes,
    fingerprint: '50:1', mtimeMs: 1, updatedAt: 1, status: 'online' }]);
  try {
    const sourceImage: Node<BaseNodeData> = {
      id: 'node-import-1', type: 'source-image', position: { x: 0, y: 0 }, parentId: 'group-role',
      data: {
        type: 'source-image', role: 'source', status: 'success', label: '角色参考',
        fileName: 'portrait.png', filePath: assetPath, relativePath: 'portrait.png', assetId,
        imageUrl: 'http://asset.localhost/' + encodeURIComponent(assetPath),
      },
    };
    const dramaAssets = {
      version: 2 as const,
      characters: [{
        id: 'char-mcp', kind: 'character' as const, name: '周行舟', key: '周行舟', summary: '', visualNotes: '',
        importance: 'main' as const, confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual' as const,
        identity: '', assetId, relativePath: 'portrait.png',
        imageUrl: 'http://asset.localhost/' + encodeURIComponent(assetPath),
        primaryReferenceImageId: 'ref-mcp',
        referenceImages: [{
          id: 'ref-mcp', kind: 'primary' as const, sourceNodeId: 'node-import-1', prompt: '',
          assetId, relativePath: 'portrait.png', filePath: assetPath,
          imageUrl: 'http://asset.localhost/' + encodeURIComponent(assetPath),
          createdAt: 1, updatedAt: 1,
        }],
      }],
      scenes: [],
      props: [],
    };
    // Simulate an already-grouped existing project (like opening a saved project)
    fixture.persisted = [sourceImage];
    fixture.content = { dramaAssets };
    useAppStore.setState({
      nodes: [sourceImage],
      groups: [{ id: 'group-role', name: '角色资产', color: '#000000', createdAt: 0, nodeIds: ['node-import-1'] }],
      dramaAssets,
      saveCurrentProjectSilent: async () => fixture.canvasId,
    });
    await useAppStore.getState().syncGroupFiles();
    await vi.waitFor(() => expect(fixture.current).toBe('角色资产/portrait.png'));
    expect(useAppStore.getState().nodes[0].data.assetId).toBe(assetId);
    expect(useAppStore.getState().dramaAssets.characters[0].relativePath).toBe('角色资产/portrait.png');
    expect(fixture.fallbackCopy).not.toHaveBeenCalled();
  } finally {
    await deleteImportedAssetIndexes([{ assetId, path: assetPath }]);
  }
});

it('removes an empty retired group folder on rename even when another image is blocked', async () => {
  const blocked: Node<BaseNodeData> = portrait('owner');
  useAppStore.setState({
    nodes: [
      { id: 'group-old', type: 'group', position: { x: 0, y: 0 }, data: { label: '分组', type: 'comment', groupId: 'group-old' } },
      { ...blocked, parentId: 'group-old' },
    ],
    groups: [{ id: 'group-old', name: '分组', color: '#000000', createdAt: 0, nodeIds: ['owner'] }],
    history: [{ nodes: [portrait('other-pinning-node')], edges: [], groups: [] }],
    saveCurrentProjectSilent: async () => fixture.canvasId,
  });
  useAppStore.getState().renameGroup('group-old', '正式分组');
  await vi.waitFor(() => expect(fixture.clearedFolders).toContain('分组'));
  expect(fixture.nativeMove).not.toHaveBeenCalled();
});
