import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { useAppStore, withLiveNamedImageMoveFence } from '../../../src/store/useAppStore';
import { createNativeProject, openNativeProjectDatabase, transact, assertNoPendingNativeSharedSync, readNativeProjectCapture, saveNativeProjectView, TRANSFER } from '../../../src/services/indexedDb/nativeProjectRepository';
import { recoverAbandonedNativeImageMove, withNativeImageMoveFence } from '../../../src/services/indexedDb/nativeProject/projectRepository';

vi.mock('@tauri-apps/api/core', async (actual) => ({ ...await actual<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(async () => undefined) }));

afterEach(() => { vi.unstubAllGlobals(); vi.mocked(invoke).mockReset().mockResolvedValue(undefined); });

it('excludes another owner and the real native write guard only while owning the fence', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  let busy = false;
  vi.stubGlobal('navigator', { locks: { async request<T>(name: string, options: LockOptions, callback: (lock: Lock | null) => Promise<T>) {
    expect(options.ifAvailable).toBe(true);
    if (busy) return callback(null);
    busy = true;
    try { return await callback({ name, mode: 'exclusive' }); } finally { busy = false; }
  } } });
  const options = { factory: new IDBFactory() };
  const { project, canvas } = await createNativeProject({ name: 'fixture' }, options);
  expect(canvas).not.toBeNull();
  const view = { projectId: project.id, canvasId: canvas!.id, episodeId: null,
    expectedProjectEpoch: project.epoch, expectedCanvasEpoch: canvas!.epoch,
    expectedCanvasRevision: canvas!.revision, document: { nodes: [], edges: [], groups: [] } };
  const checkWrite = async () => {
    const db = await openNativeProjectDatabase(false, options);
    try { await transact(db!, 'readwrite', options, (tx) => assertNoPendingNativeSharedSync(tx, project.id), [TRANSFER], true); }
    finally { db?.close(); }
  };
  await expect(withNativeImageMoveFence(project.id, canvas!.id, 1, async () => 'stale must not run', options)).resolves.toBeUndefined();
  await withNativeImageMoveFence(project.id, canvas!.id, 0, async (permit) => {
    await expect(checkWrite()).rejects.toThrow('project-named-image-relocation-pending');
    await recoverAbandonedNativeImageMove(project.id, options);
    await expect(checkWrite()).rejects.toThrow('project-named-image-relocation-pending');
    await expect(withNativeImageMoveFence(project.id, canvas!.id, 0, async () => 'second must not run', options)).resolves.toBeUndefined();
    await expect(saveNativeProjectView(view, options)).rejects.toThrow('project-named-image-relocation-pending');
    await expect(saveNativeProjectView(view, { ...options, imageMove: { ...permit, nonce: 'not owner' } }))
      .rejects.toThrow('project-named-image-relocation-pending');
    await expect(saveNativeProjectView(view, { ...options, imageMove: permit })).resolves.toMatchObject({ changeRevision: 1 });
  }, options);
  await expect(checkWrite()).resolves.toBeUndefined();
  await expect(saveNativeProjectView(view, options)).rejects.toThrow('canvas-version-conflict');
  const db = await openNativeProjectDatabase(false, options);
  try {
    await transact(db!, 'readwrite', options, async (tx) => {
      tx.objectStore(TRANSFER).add({ operationId: 'native-named-image-move:' + project.id, canvasId: canvas!.id,
        nonce: 'abandoned-test', kind: 'native-named-image-move-v1' });
    }, [TRANSFER], true);
  } finally { db?.close(); }
  vi.mocked(invoke).mockRejectedValueOnce(new Error('native thread still alive'));
  await recoverAbandonedNativeImageMove(project.id, options);
  await expect(checkWrite()).rejects.toThrow('project-named-image-relocation-pending');
  await recoverAbandonedNativeImageMove(project.id, options);
  await expect(checkWrite()).resolves.toBeUndefined();
  await expect(readNativeProjectCapture(project.id, options)).resolves.toMatchObject({ changeRevision: 2,
    aggregate: { canvas: { revision: canvas!.revision + 2 } } });
});


it.each([false, true])('retries a settled native move without reloading or losing an ordinary canvas save (caller retry=%s)', async (laterRetry) => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  let locked = false;
  vi.stubGlobal('navigator', { locks: { async request(name: string, _options: LockOptions, callback: (lock: Lock | null) => Promise<unknown>) {
    if (locked) return callback(null);
    locked = true;
    try { return await callback({ name, mode: 'exclusive' }); } finally { locked = false; }
  } } });
  let stillRunning = laterRetry;
  let releaseAttempts = 0;
  vi.mocked(invoke).mockImplementation(async (_name, params) => {
    if ((params as { action?: string } | undefined)?.action === 'recover' && (++releaseAttempts === 1 || stillRunning)) throw new Error('worker not yet idle');
  });
  const options = { factory: new IDBFactory() };
  const { project, canvas } = await createNativeProject({ name: 'fixture' }, options);
  const view = { projectId: project.id, canvasId: canvas!.id, episodeId: null,
    expectedProjectEpoch: project.epoch, expectedCanvasEpoch: canvas!.epoch,
    expectedCanvasRevision: canvas!.revision, document: { nodes: [], edges: [], groups: [] } };
  await expect(withNativeImageMoveFence(project.id, canvas!.id, 0, async () => 'verified rename published', options))
    .resolves.toBe('verified rename published');
  const draft = { ...view, document: { ...view.document, nodes: [{
    id: 'live-note', type: 'ai-text', position: { x: 1, y: 2 }, data: { type: 'ai-text', label: '保留未保存正文', prompt: '尚未写入磁盘' },
  }] } };
  if (laterRetry) await expect(saveNativeProjectView(draft, options)).rejects.toThrow('project-named-image-relocation-pending');
  stillRunning = false;
  await expect(saveNativeProjectView(draft, options)).resolves.toMatchObject({ changeRevision: 1 });
  const saved = await readNativeProjectCapture(project.id, options);
  expect(saved?.aggregate.canvases[0].nodes).toEqual(draft.document.nodes);
  expect(releaseAttempts).toBeGreaterThanOrEqual(2);
});

it('does not unlock an uncertain active move even after a later native-idle check', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('navigator', { locks: { async request(name: string, _options: LockOptions, callback: (lock: Lock | null) => Promise<unknown>) {
    return callback({ name, mode: 'exclusive' });
  } } });
  const options = { factory: new IDBFactory() };
  const { project, canvas } = await createNativeProject({ name: 'fixture' }, options);
  const view = { projectId: project.id, canvasId: canvas!.id, episodeId: null,
    expectedProjectEpoch: project.epoch, expectedCanvasEpoch: canvas!.epoch,
    expectedCanvasRevision: canvas!.revision, document: { nodes: [], edges: [], groups: [] } };
  await expect(withNativeImageMoveFence(project.id, canvas!.id, 0, async () => { throw new Error('physical result cannot be proved'); }, options))
    .rejects.toThrow('physical result cannot be proved');
  await recoverAbandonedNativeImageMove(project.id, options);
  await expect(saveNativeProjectView(view, options)).rejects.toThrow('project-named-image-relocation-pending');
  await expect(readNativeProjectCapture(project.id, options)).resolves.toMatchObject({ changeRevision: 0 });
});

it('blocks live deletion/reference writes until the exact owner projection is published', async () => {
  const old = useAppStore.getState();
  const projectId = 'p2-11111111-1111-4111-8111-111111111111';
  const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
  useAppStore.setState({ currentProjectId: canvasId, projectExecutionContext: {
    kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId, canvasId, episodeId: null,
    projectEpoch: 0, canvasEpoch: 0, canvasRevision: 0, runtimeEpoch: 'synthetic-old',
  } });
  try {
    await withLiveNamedImageMoveFence(useAppStore.getState, projectId, async (publish) => {
      expect(() => useAppStore.setState({ nodes: [] })).toThrow('生成图片正在移动');
      expect(() => useAppStore.getState().setNodes([])).toThrow('生成图片正在移动');
      expect(useAppStore.getState().projectExecutionContext?.runtimeEpoch).toBe('synthetic-old');
      publish(() => useAppStore.setState((before) => ({ projectExecutionContext:
        { ...before.projectExecutionContext!, runtimeEpoch: 'synthetic-new' } })));
      expect(useAppStore.getState().projectExecutionContext?.runtimeEpoch).toBe('synthetic-new');
    });
    expect(() => useAppStore.setState({ nodes: [] })).not.toThrow();
  } finally { useAppStore.setState(old, true); }
});
it('does not clear an ABA replacement marker on an ordinary save retry', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('navigator', { locks: { async request(name: string, _options: LockOptions, callback: (lock: Lock | null) => Promise<unknown>) {
    return callback({ name, mode: 'exclusive' });
  } } });
  const options = { factory: new IDBFactory() };
  const { project, canvas } = await createNativeProject({ name: 'fixture' }, options);
  const key = 'native-named-image-move:' + project.id;
  const replaced = { operationId: key, kind: 'native-named-image-move-v1', nonce: '12345678-1234-4234-8234-123456789012',
    canvasId: canvas!.id, placement: 'settled' };
  let inserted = false;
  vi.mocked(invoke).mockImplementation(async (_name, params) => {
    if ((params as { action?: string } | undefined)?.action !== 'recover' || inserted) return;
    inserted = true;
    const db = await openNativeProjectDatabase(false, options);
    try { await transact(db!, 'readwrite', options, async (tx) => { tx.objectStore(TRANSFER).put(replaced); }, [TRANSFER], true); }
    finally { db?.close(); }
  });
  expect(await withNativeImageMoveFence(project.id, canvas!.id, 0, async () => 'settled older operation', options)).toBe('settled older operation');
  await expect(saveNativeProjectView({ projectId: project.id, canvasId: canvas!.id, episodeId: null,
    expectedProjectEpoch: project.epoch, expectedCanvasEpoch: canvas!.epoch, expectedCanvasRevision: canvas!.revision,
    document: { nodes: [], edges: [], groups: [] } }, options)).rejects.toThrow('project-named-image-relocation-pending');
  const db = await openNativeProjectDatabase(false, options);
  try {
    const actual = await transact(db!, 'readonly', options, (tx) => new Promise((resolve, reject) => {
      const read = tx.objectStore(TRANSFER).get(key);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    }), [TRANSFER]);
    expect(actual).toEqual(replaced);
  } finally { db?.close(); }
});
