import { createHash } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
// 生产入口在操作前已经装载 Store；冷启动时也让依赖在创建临时文件和共享测试状态之前就绪。
import '../../src/store/useAppStore';
import type { AppState } from '../../src/store/useAppStore';
import type { BaseNodeData } from '../../src/types';
import type { NativeGeneratedImageOwnership } from '../../src/services/indexedDb/nativeGeneratedImageOwnership';
import type { NativeNamedImagePlacement } from '../../src/services/indexedDb/mediaRelocations';
import { prepareNativeMediaTrashIntent, readNativeMediaTrashIntent } from '../../src/services/fs/undoTrashJournal';
import { nativeGeneratedMediaTrashState, restoreNativeGeneratedMediaFromTrash, stageDeletedNativeGeneratedMedia } from '../../src/services/fs/trash';

const fixture = vi.hoisted(() => ({ project: 'p2-12345678-9012-4567-8901-234567890123',
  canvas: 'c2-22345678-9012-4567-8901-234567890123', rootRef: 'r2-32345678-9012-4567-8901-234567890123',
  operation: '42345678-9012-4567-8901-234567890123', root: '', referenced: false, indexed: false, rejectSave: false,
  unix: undefined as { directory: string; actions: string[]; pluginPaths: string[]; original: string; bytes: number; sha256: string } | undefined,
  placements: [] as NativeNamedImagePlacement[],
  witness: undefined as NativeGeneratedImageOwnership | undefined, cas: vi.fn(), save: vi.fn(), moves: vi.fn(), lostReply: false }));
const exists = (path: string) => access(path).then(() => true, () => false);
function pluginPath(path: string) {
  if (!fixture.unix) return path;
  fixture.unix.pluginPaths.push(path);
  if (!path.startsWith(fixture.root + '/') || path.includes('/.trash')) throw new Error('hidden path denied');
  return join(fixture.unix.directory, path.slice(fixture.root.length + 1));
}
vi.mock('@tauri-apps/plugin-fs', async (original) => ({ ...await original<typeof import('@tauri-apps/plugin-fs')>(),
  exists: (path: string) => exists(pluginPath(path)), mkdir: (path: string, options?: { recursive?: boolean }) => mkdir(pluginPath(path), options),
  lstat: async (path: string) => { const info = await lstat(pluginPath(path)); return { isFile: info.isFile(), isSymlink: info.isSymbolicLink(), size: info.size }; } }));
vi.mock('../../src/services/fs/core', async (original) => ({ ...await original<typeof import('../../src/services/fs/core')>(),
  isTauriEnv: () => true, getProjectDataDir: async () => fixture.root, getNativeProjectOwner: () => fixture.project,
  isSharedProjectDataDir: () => true, notifyProjectDiskChanged: vi.fn() }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProjectRepository')>(),
  readNativeProjectCapture: async () => ({ changeRevision: 7, aggregate: {
    project: { id: fixture.project, storageRootRef: fixture.rootRef, kind: 'standalone', storageBindings: [fixture.rootRef] },
    canvases: [{ id: fixture.canvas, storageRootRef: fixture.rootRef }], episodes: [],
  } }),
}));
vi.mock('../../src/services/indexedDb/nativeProject/projectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProject/projectRepository')>(),
  withNativeImageMoveFence: async (_project: string, _canvas: string, revision: number, work: (permit: { nonce: string }) => unknown) => {
    expect(revision).toBe(7); fixture.cas(); return work({ nonce: 'exact-test-lease' });
  },
}));
vi.mock('../../src/services/fs/nativeNodeTrash', () => ({ createNativeNodeTrashGuard: async () => ({
  generatedOwnership: fixture.witness, references: new Set(fixture.referenced ? [fixture.root + '/generated.png'] : []),
  isCurrent: async (nonce: string) => nonce === 'exact-test-lease',
}) }));
vi.mock('../../src/services/indexedDb/mediaRelocations', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/mediaRelocations')>(),
  listNamedImagePlacements: async () => fixture.placements, prepareNamedImagePlacement: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/indexedDbService', async (original) => ({ ...await original<typeof import('../../src/services/indexedDbService')>(),
  getAllAssetIndexes: async () => fixture.indexed ? [{ path: fixture.root + '/generated.png' }] : [] }));
vi.mock('../../src/store/store.projects', async (original) => ({ ...await original<typeof import('../../src/store/store.projects')>(),
  saveNamedImageMoveProjection: async (_get: unknown, _permit: unknown, _nodes: unknown, check: () => void) => {
    check(); fixture.save(); if (fixture.rejectSave) throw new Error('fixture: save blocked'); return 8;
  },
}));
vi.mock('@tauri-apps/api/core', async (original) => ({ ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: async (command: string, args: Record<string, string | number>) => {
    const directory = fixture.unix?.directory ?? fixture.root;
    if (command === 'inspect_project_archive_assets') {
      const rows = [];
      for (const path of args.selectedPaths as unknown as string[]) {
        const input = await readFile(join(directory, path)).catch(() => undefined);
        if (input) rows.push({ path, bytes: input.length, sha256: createHash('sha256').update(input).digest('hex') });
      }
      return rows;
    }
    expect(command).toBe('relocate_native_named_image');
    expect(args.projectId).toBe(fixture.project);
    fixture.unix?.actions.push(String(args.action));
    const source = join(directory, String(args.source)), target = join(directory, String(args.target));
    if (args.action === 'inspect-trash') {
      expect(fixture.root).toMatch(/^\/(?!\/)/);
      expect(args).not.toHaveProperty('nonce');
      if (fixture.unix) expect(args).toMatchObject({ target: fixture.unix.original, bytes: fixture.unix.bytes, sha256: fixture.unix.sha256 });
      expect(args.source).toMatch(/^\.trash\/native-(image|video)-[a-f0-9-]{36}\./);
      if (!await exists(source)) return false;
      if ((await lstat(source)).size !== args.bytes) throw new Error('staged file changed');
      return true;
    }
    expect(args.nonce).toBe('exact-test-lease');
    if (args.action === 'prepare-trash') {
      expect(fixture.root).toMatch(/^\/(?!\/)/);
      expect(args.target).toMatch(/^\.trash\/native-(image|video)-[a-f0-9-]{36}\./);
      if (fixture.unix) expect(args).toMatchObject({ source: fixture.unix.original, bytes: fixture.unix.bytes, sha256: fixture.unix.sha256 });
      await mkdir(join(directory, '.trash'), { recursive: true });
      return null;
    }
    const input = await readFile(source);
    expect(args.bytes).toBe(input.length);
    expect(args.sha256).toBe(createHash('sha256').update(input).digest('hex'));
    if (args.action === 'verify-trash') return;
    if (await exists(target)) throw new Error('occupied');
    if (args.action === 'trash') expect(fixture.save).toHaveBeenCalled();
    await rename(source, target); fixture.moves(args.action);
    if (fixture.lostReply) throw new Error('lost reply after rename');
  },
}));

it.runIf(process.platform === 'win32')('keeps legacy/shared bytes, then moves only the proved image, refuses collision and reconciles lost replies', async () => {
  fixture.root = (await mkdtemp(join(tmpdir(), 'aicanvas-image-trash-'))).replaceAll('\\', '/');
  try {
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8Z0AAAAASUVORK5CYII=', 'base64');
    const proof = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const original = join(fixture.root, 'generated.png');
    await writeFile(original, bytes);
    const artifactId = `native-media-${fixture.operation}`;
    const data: BaseNodeData = { type: 'ai-image', status: 'success', label: '生成图片', relativePath: 'generated.png',
      filePath: original, storageRootRef: fixture.rootRef, nativeRootImage: proof, artifactId };
    const context = { kind: 'canvas', projectId: fixture.project, canvasId: fixture.canvas };
    const snapshot = { projectExecutionContext: context, nodes: [], history: [], messages: [] } as unknown as AppState;
    const get = () => snapshot, node = { id: 'source', data }, current = () => true;
    const retained = vi.fn();
    await expect(stageDeletedNativeGeneratedMedia(get, node, current, retained)).resolves.toBe(false);
    expect(retained).toHaveBeenLastCalledWith('ownership');
    expect(await readFile(original)).toEqual(bytes);
    fixture.witness = { kind: 'native-generated-image-ownership-v1', projectId: `native-generated-image-ownership-v1:${fixture.operation}`,
      ownerProjectId: fixture.project, operationId: fixture.operation, canvasId: fixture.canvas, nodeId: node.id,
      rootRef: fixture.rootRef, relativePath: 'generated.png', ...proof };
    fixture.referenced = true;
    await expect(stageDeletedNativeGeneratedMedia(get, node, current)).resolves.toBe(false);
    expect(fixture.cas).not.toHaveBeenCalled();
    fixture.referenced = false;
    fixture.indexed = true;
    await expect(stageDeletedNativeGeneratedMedia(get, node, current, retained)).resolves.toBe(false);
    expect(retained).toHaveBeenLastCalledWith('indexed');
    expect(fixture.cas).not.toHaveBeenCalled();
    expect(await readFile(original)).toEqual(bytes);
    fixture.indexed = false;
    fixture.rejectSave = true;
    await expect(stageDeletedNativeGeneratedMedia(get, node, current, retained)).resolves.toBe(false);
    expect(retained).toHaveBeenLastCalledWith('verification');
    expect(fixture.moves).not.toHaveBeenCalled();
    expect(await readFile(original)).toEqual(bytes);
    fixture.rejectSave = false;
    fixture.lostReply = true;
    await expect(stageDeletedNativeGeneratedMedia(get, node, current)).resolves.toBe(true);
    expect(await exists(original)).toBe(false);
    const names = await readdir(join(fixture.root, '.trash'));
    expect(names).toHaveLength(1);
    const staged = join(fixture.root, '.trash', names[0]);
    expect(await readFile(staged)).toEqual(bytes);
    const stateAfterReopen = () => nativeGeneratedMediaTrashState(fixture.project, fixture.rootRef, fixture.root, artifactId, 'generated.png', proof);
    await expect(stateAfterReopen()).resolves.toMatchObject({ artifactId, stagedName: names[0] });
    await writeFile(original, 'unrelated');
    await expect(restoreNativeGeneratedMediaFromTrash(get, artifactId, current)).rejects.toThrow('占用');
    expect(await readFile(original, 'utf8')).toBe('unrelated');
    expect(await readFile(staged)).toEqual(bytes);
    await rm(original);
    await expect(restoreNativeGeneratedMediaFromTrash(get, artifactId, current)).resolves.toBe(true);
    expect(await readFile(original)).toEqual(bytes);
    expect(await readdir(join(fixture.root, '.trash'))).toEqual([]);
    await expect(stateAfterReopen()).resolves.toBeUndefined();
    await expect(stageDeletedNativeGeneratedMedia(get, node, current)).resolves.toBe(true);
    expect(await readdir(join(fixture.root, '.trash'))).toEqual(names);
    expect(fixture.moves.mock.calls).toEqual([['trash'], ['restore'], ['trash']]);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
}, 15_000);

it.each(['image', 'video'] as const)('AC-6 Unix %s uses restricted trash commands during staging, inspection and lost replies', async kind => {
  const directory = await mkdtemp(join(tmpdir(), 'aicanvas-unix-trash-'));
  const projectId = fixture.project, canvasId = fixture.canvas, rootRef = fixture.rootRef;
  const nonce = process.env.MEDIA_TEST_NONCE ?? crypto.randomUUID();
  const operationId = crypto.randomUUID(), artifactId = 'native-media-' + operationId;
  const relativePath = '生成_' + nonce + (kind === 'image' ? '.png' : '.mp4');
  const original = join(directory, relativePath);
  const bytes = Buffer.from(nonce);
  const proof = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const actions: string[] = [], pluginPaths: string[] = [];
  fixture.unix = { directory, actions, pluginPaths, original: relativePath, ...proof };
  fixture.root = '/Volumes/素材/' + operationId;
  fixture.indexed = fixture.referenced = fixture.rejectSave = false;
  fixture.lostReply = true;
  const node = { id: 'unix', data: { status: 'success', label: '生成', relativePath, artifactId,
    storageRootRef: rootRef, filePath: fixture.root + '/' + relativePath,
    ...(kind === 'image' ? { type: 'ai-image', nativeRootImage: proof } : { type: 'ai-video', nativeRootVideo: proof }),
  } as BaseNodeData };
  const snapshot = { nodes: [], history: [], messages: [], projectExecutionContext: { kind: 'canvas', projectId, canvasId } } as unknown as AppState;
  const get = () => snapshot, current = () => true;
  const state = () => nativeGeneratedMediaTrashState(projectId, rootRef, fixture.root, artifactId, relativePath, proof);
  const guard = await import('../../src/services/fs/nativeNodeTrash');
  vi.spyOn(guard, 'createNativeNodeTrashGuard').mockResolvedValue({
    generatedOwnership: { ownerProjectId: projectId, canvasId, nodeId: node.id, rootRef, operationId, relativePath, ...proof },
    references: new Set(), chatImagePaths: new Map(), isCurrent: async () => true,
  });
  try {
    await writeFile(original, bytes);
    await expect(stageDeletedNativeGeneratedMedia(get, node, current)).resolves.toBe(true);
    expect(actions).toEqual(['prepare-trash', 'trash', 'inspect-trash', 'verify-trash']);
    const intent = await state();
    expect(intent).toMatchObject({ artifactId, originalRelativePath: relativePath, ...proof });
    expect(intent!.stagedName.startsWith('native-' + kind + '-')).toBe(true);
    const staged = join(directory, '.trash', intent!.stagedName);
    expect(await readFile(staged)).toEqual(bytes);
    await writeFile(staged, Buffer.alloc(1));
    await expect(state()).rejects.toThrow('staged file changed');
    await writeFile(staged, bytes);
    await expect(restoreNativeGeneratedMediaFromTrash(get, artifactId, current)).resolves.toBe(true);
    expect(actions.slice(-3)).toEqual(['inspect-trash', 'restore', 'inspect-trash']);
    await expect(state()).resolves.toBeUndefined();
    expect(await readFile(original)).toEqual(bytes);
    expect(pluginPaths.some(path => path.includes('/.trash'))).toBe(false);
    expect(fixture.moves.mock.calls).toEqual([['trash'], ['restore']]);
    console.info('UNIX_TRASH_RESTORED', kind, await readFile(original, 'utf8'));
  } finally {
    fixture.unix = undefined;
    fixture.lostReply = false;
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

const movedImageName = crypto.randomUUID() + '.png';
it('撤销回收后搬入分组，再次撤销只接受历史节点指向的唯一已核验原件 · ' + movedImageName, async () => {
  fixture.root = (await mkdtemp(join(tmpdir(), 'aicanvas-restore-group-'))).replaceAll('\\', '/');
  try {
    const projectId = fixture.project, canvasId = fixture.canvas, rootRef = fixture.rootRef;
    const artifactId = 'native-media-' + crypto.randomUUID(), nodeId = 'source';
    const original = movedImageName, grouped = '分组/' + movedImageName;
    const bytes = Buffer.from(crypto.randomUUID());
    const proof = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const intent = { projectId, canvasId, rootRef, artifactId, nodeId, ...proof, originalRelativePath: original,
      stagedName: 'native-image-' + crypto.randomUUID() + '.png' };
    await prepareNativeMediaTrashIntent(intent);
    await mkdir(join(fixture.root, '分组'));
    const path = join(fixture.root, grouped);
    await writeFile(path, bytes);
    const get = () => ({ projectExecutionContext: { kind: 'canvas', projectId, canvasId } } as unknown as AppState);
    const moved = { id: 'native-named-image-placement:' + projectId + ':' + artifactId,
      projectId, rootRef, ownerNodeId: nodeId, artifactId, ...proof, paths: [original, grouped] };
    const restore = () => restoreNativeGeneratedMediaFromTrash(get, artifactId, () => true, grouped);
    await expect(restore()).rejects.toThrow('无法确认');
    fixture.placements = [{ ...moved, ownerNodeId: 'unrelated' }];
    await expect(restore()).rejects.toThrow('无法确认');
    fixture.placements = [moved];
    await expect(restore()).resolves.toBe(false);
    expect(await readFile(path)).toEqual(bytes);
    expect(await readNativeMediaTrashIntent(projectId, artifactId)).toMatchObject(intent);
    await writeFile(join(fixture.root, original), bytes);
    await expect(restore()).rejects.toThrow('无法确认');
    await writeFile(path, Buffer.alloc(bytes.length));
    await expect(restore()).rejects.toThrow('无法确认');
    expect(await readFile(join(fixture.root, original))).toEqual(bytes);
  } finally {
    fixture.placements = [];
    await rm(fixture.root, { recursive: true, force: true });
  }
});

const videoName = '生成视频_' + crypto.randomUUID() + '.mp4';
it.runIf(process.platform === 'win32')('独占生成视频仅暂存原件，保留共享引用，拒绝冒名路径及占位覆盖 · ' + videoName, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aicanvas-video-trash-'));
  fixture.root = directory.replaceAll('\\', '/');
  const projectId = fixture.project, canvasId = fixture.canvas, rootRef = fixture.rootRef;
  const operationId = crypto.randomUUID(), artifactId = 'native-media-' + operationId;
  const bytes = Buffer.from(videoName), original = join(directory, videoName);
  const proof = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const node = { id: 'v11', data: { type: 'ai-video', label: '生成视频', status: 'success', filePath: original,
    storageRootRef: rootRef, relativePath: videoName, nativeRootVideo: proof, artifactId } satisfies BaseNodeData };
  const snapshot = { nodes: [], messages: [], history: [{ nodes: [node] }],
    projectExecutionContext: { kind: 'canvas', projectId, canvasId } } as unknown as AppState;
  const get = () => snapshot, current = () => true;
  const owning = { ownerProjectId: projectId, operationId, canvasId, nodeId: node.id, rootRef, relativePath: videoName, ...proof };
  const guard = await import('../../src/services/fs/nativeNodeTrash');
  const journal = await import('../../src/services/fs/undoTrashJournal');
  const stage = () => stageDeletedNativeGeneratedMedia(get, node, current);
  const restore = () => restoreNativeGeneratedMediaFromTrash(get, artifactId, current, videoName);
  fixture.indexed = fixture.rejectSave = fixture.referenced = false;
  fixture.lostReply = true;
  vi.spyOn(guard, 'createNativeNodeTrashGuard').mockResolvedValue({
    generatedOwnership: owning, references: new Set(), chatImagePaths: new Map(), isCurrent: async () => true,
  });
  try {
    await writeFile(original, bytes);
    snapshot.nodes = [{ ...node, id: 'other', position: { x: 0, y: 0 } }];
    await expect(stage()).resolves.toBe(false);
    expect(await readFile(original)).toEqual(bytes);
    snapshot.nodes = [];
    await expect(stage()).resolves.toBe(true);
    expect(await exists(original)).toBe(false);
    const [name] = await readdir(join(directory, '.trash'));
    expect(name).toMatch(/^native-video-[a-f0-9-]{36}\.mp4$/);
    const staged = join(directory, '.trash', name);
    expect(await readFile(staged)).toEqual(bytes);
    expect(journal.isUndoTrashPathProtected(staged, join(directory, '.trash'), [], new Set())).toBe(true);
    const intents = await journal.listNativeMediaTrashIntents(projectId, canvasId);
    expect(intents).toContainEqual(expect.objectContaining({ artifactId, originalRelativePath: videoName, stagedName: name }));
    const intent = intents.find((row) => row.artifactId === artifactId)!;
    for (const patch of [{ originalRelativePath: 'other/' + videoName }, { stagedName: name.replace('video', 'image') },
      { stagedName: name.replace('.mp4', '.mov') }]) {
      await expect(prepareNativeMediaTrashIntent({ ...intent, artifactId: 'native-media-' + crypto.randomUUID(), ...patch }))
        .rejects.toThrow('无效');
    }
    await writeFile(original, 'occupied');
    await expect(restore()).rejects.toThrow('占用');
    expect(await readFile(original, 'utf8')).toBe('occupied');
    expect(await readFile(staged)).toEqual(bytes);
    await rm(original);
    await expect(restore()).resolves.toBe(true);
    expect(await readFile(original)).toEqual(bytes);
    await expect(stage()).resolves.toBe(true);
    expect(await readdir(join(directory, '.trash'))).toEqual([name]);
    await expect(restore()).resolves.toBe(true);
    expect(await readFile(original)).toEqual(bytes);
    expect(fixture.moves.mock.calls).toEqual([['trash'], ['restore'], ['trash'], ['restore']]);
  } finally {
    fixture.lostReply = false;
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
