import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listNamedImagePlacements, prepareNamedImagePlacement, retiredMediaPaths } from '../../../src/services/indexedDb/mediaRelocations';
import { createNativeMediaDisplayResolver } from '../../../src/services/ai/nativeMedia/nativeMediaDisplay';

const projectId = 'p2-11111111-1111-4111-8111-111111111111';
const canvasId = 'c2-44444444-4444-4444-8444-444444444444';
const targetCanvasId = 'c2-55555555-5555-4555-8555-555555555555';
const targetProjectId = 'p2-66666666-6666-4666-8666-666666666666';
const rootRef = 'r2-22222222-2222-4222-8222-222222222222';
const project = { id: projectId, storageRootRef: rootRef, storageBindings: [{ rootRef }] };
const proof = { sha256: 'a'.repeat(64), bytes: 50 };
const origin = 'a.png', grouped = 'Group/a.png';
const fixture = { ...proof, projectId, rootRef, artifactId: 'native-media-33333333-3333-4333-8333-333333333333', ownerNodeId: 'node-1' };
const io = vi.hoisted(() => ({ db: undefined as IDBDatabase | undefined, inspect: vi.fn(), copy: vi.fn() }));
vi.mock('../../../src/services/indexedDb/schema', () => ({ openDB: async () => io.db, STORE_METADATA: 'metadata' }));
vi.mock('../../../src/services/fs/core', () => ({
  getNativeProjectOwner: (id: string) => id === canvasId ? projectId : id === targetCanvasId ? targetProjectId : id, getProjectDataDir: async () => 'C:/disposable',
  isTauriEnv: () => true,
  joinPath: (...parts: string[]) => parts.join('/'), stripVerbatimPrefix: (path: string) => path,
  getAssetUrlFromPath: async (filePath: string) => 'http://asset.localhost/' + encodeURIComponent(filePath),
}));
vi.mock('../../../src/services/indexedDb/nativeProjectRepository', () => ({ readNativeProject: async (id: string) => ({ project: id === projectId ? project : { id, storageRootRef: 'r2-different' } }) }));
vi.mock('../../../src/services/fileService', () => ({ copyFileToProjectData: io.copy }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: io.inspect }));
beforeEach(async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  io.inspect.mockReset();
  io.copy.mockReset();
  io.db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = new IDBFactory().open('disposable', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('metadata', { keyPath: 'id' }); };
    open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  });
});
afterEach(() => { io.db?.close(); vi.unstubAllGlobals(); });

it('keeps a valid original if a concurrently occupied target fails the digest', async () => {
  await prepareNamedImagePlacement(fixture, origin, grouped);
  io.inspect.mockResolvedValue([{ ...proof, path: origin }, { ...proof, sha256: 'b'.repeat(64), path: grouped }]);
  const resolver = createNativeMediaDisplayResolver(project as Parameters<typeof createNativeMediaDisplayResolver>[0]);
  await expect(resolver.rootImage(rootRef, { ...proof, relativePath: origin })).resolves.toMatchObject({ relativePath: origin });
});

it('resolves a moved artifact from its original immutable location after reopen, but rejects two matches', async () => {
  await prepareNamedImagePlacement(fixture, origin, grouped);
  io.inspect.mockResolvedValue([{ ...proof, path: grouped }]);
  const display = () => createNativeMediaDisplayResolver(project as Parameters<typeof createNativeMediaDisplayResolver>[0]).rootImage(rootRef, { ...proof, relativePath: origin });
  await expect(display()).resolves.toMatchObject({ relativePath: grouped });
  io.inspect.mockResolvedValue([{ ...proof, path: origin }, { ...proof, path: grouped }]);
  await expect(display()).rejects.toThrow('inconsistent');
});

it('reserves only the exact known project locations without absolute paths in journal', async () => {
  await prepareNamedImagePlacement(fixture, origin, grouped);
  const [journal] = await listNamedImagePlacements(projectId);
  expect(journal.paths).toEqual([origin, grouped]);
  expect(JSON.stringify(journal)).not.toContain('C:/disposable');
  expect(await retiredMediaPaths()).toEqual(new Set(['c:/disposable/a.png', 'c:/disposable/group/a.png']));
  await expect(prepareNamedImagePlacement({ ...fixture, ownerNodeId: 'other' }, origin, 'Group/b.png')).rejects.toThrow('changed');
});

it('reuses the original artifact on same-project paste even if the clipboard predates a move', async () => {
  await prepareNamedImagePlacement(fixture, origin, grouped);
  io.inspect.mockResolvedValue([{ ...proof, path: grouped }]);
  const { copyNodeMedia } = await import('../../../src/services/nodeMediaCopy');
  const original = { type: 'ai-image' as const, label: 'fixture', status: 'success' as const,
    nativeRootImage: proof, artifactId: fixture.artifactId, storageRootRef: rootRef, relativePath: origin,
    filePath: 'C:/disposable/a.png', imageUrl: 'http://asset.localhost/' + encodeURIComponent('C:/disposable/a.png') };
  await expect(copyNodeMedia(original, canvasId)).resolves.toMatchObject({ relativePath: grouped,
    artifactId: fixture.artifactId, nativeRootImage: proof });
  expect(original.relativePath).toBe(origin);
  const live = { ...original, relativePath: grouped, filePath: 'C:/disposable/' + grouped,
    imageUrl: 'http://asset.localhost/' + encodeURIComponent('C:/disposable/' + grouped) };
  await expect(copyNodeMedia(live, canvasId)).resolves.toMatchObject({ relativePath: grouped, artifactId: fixture.artifactId });
  expect(io.copy).not.toHaveBeenCalled();
  io.copy.mockResolvedValue({ filePath: 'D:/other/a.png', assetUrl: 'http://asset.localhost/D%3A%2Fother%2Fa.png' });
  const independent = await copyNodeMedia(live, targetCanvasId);
  expect(io.copy).toHaveBeenCalledExactlyOnceWith('C:/disposable/' + grouped, targetCanvasId,
    expect.objectContaining({ redactErrors: true, reuseExistingProjectFile: true, deduplicateByContent: true }));
  expect(independent.nativeRootImage).toBeUndefined();
  expect(independent.artifactId).toBeUndefined();
});

it('reuses a registered screenshot on node paste after its original was grouped', async () => {
  const artifactId = 'native-clipboard-image-77777777-7777-4777-8777-777777777777';
  await prepareNamedImagePlacement({ ...fixture, artifactId }, origin, origin, true);
  await prepareNamedImagePlacement({ ...fixture, artifactId }, origin, grouped);
  io.inspect.mockResolvedValue([{ ...proof, path: grouped }]);
  const { copyNodeMedia } = await import('../../../src/services/nodeMediaCopy');
  const pasted = await copyNodeMedia({ type: 'ai-image', label: '截图', nativeRootImage: proof, artifactId,
    storageRootRef: rootRef, relativePath: origin, filePath: 'C:/disposable/a.png',
    imageUrl: 'http://asset.localhost/' + encodeURIComponent('C:/disposable/a.png') }, canvasId);
  expect(pasted).toMatchObject({ artifactId, relativePath: grouped, nativeRootImage: proof });
  expect(io.copy).not.toHaveBeenCalled();
});

it('requires clipboard registration before paths can move and never adopts archived content by a name guess', async () => {
  const clipboard = { ...fixture, artifactId: 'native-clipboard-image-77777777-7777-4777-8777-777777777777' };
  await expect(prepareNamedImagePlacement(clipboard, origin, grouped)).rejects.toThrow('Missing or repeated');
  await prepareNamedImagePlacement(clipboard, origin, origin, true);
  await expect(prepareNamedImagePlacement(clipboard, origin, origin, true)).rejects.toThrow('Missing or repeated');
  await prepareNamedImagePlacement(clipboard, origin, grouped);
  io.inspect.mockResolvedValue([{ ...proof, path: grouped }]);
  const resolver = createNativeMediaDisplayResolver(project as Parameters<typeof createNativeMediaDisplayResolver>[0]);
  await expect(resolver.rootImage(rootRef, { ...proof, relativePath: origin, artifactId: clipboard.artifactId }))
    .resolves.toMatchObject({ relativePath: grouped, filePath: 'C:/disposable/' + grouped });
  const reimported = { ...clipboard, artifactId: 'native-clipboard-image-88888888-8888-4888-8888-888888888888' };
  await expect(resolver.rootImage(rootRef, { ...proof, relativePath: grouped, artifactId: reimported.artifactId }))
    .resolves.toMatchObject({ relativePath: grouped });
  await expect(prepareNamedImagePlacement(reimported, grouped, origin)).rejects.toThrow('Missing or repeated');
});

it('keeps manual registration distinct and resolves the same proved file from pre-move aliases', async () => {
  const manual = { ...fixture, artifactId: 'native-manual-image-99999999-9999-4999-8999-999999999999' };
  await expect(prepareNamedImagePlacement(manual, grouped, grouped, true)).rejects.toThrow('Invalid local image provenance');
  await expect(prepareNamedImagePlacement(manual, grouped, origin)).rejects.toThrow('Missing or repeated');
  await prepareNamedImagePlacement(manual, grouped, grouped, 'manual');
  await prepareNamedImagePlacement(manual, grouped, origin);
  io.inspect.mockResolvedValue([{ ...proof, path: origin }]);
  const resolver = createNativeMediaDisplayResolver(project as Parameters<typeof createNativeMediaDisplayResolver>[0]);
  await expect(resolver.rootImage(rootRef, { ...proof, relativePath: grouped, artifactId: manual.artifactId }))
    .resolves.toMatchObject({ relativePath: origin });
});
