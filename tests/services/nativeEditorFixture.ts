/** 剪辑测试使用真实原生项目、分集与画布仓储。仅文件系统与展示 URL 由内存夹具提供。 */
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, vi } from 'vitest';
import type { CanvasContext } from '../../src/types/project';
import type { VideoEditorProjectRecord } from '../../src/types/videoEditor';
import { projectNativeCatalogEntry } from '../../src/store/nativeProjectView';
// 仓储首次准备素材会动态导入整个文件服务。模块装配与测试夹具一起加载，单例仍用默认超时。
import '../../src/services/fileService';
import {
  CANVASES, EXCHANGE, ROOTS, createNativeEpisode, createNativeProject,
  openNativeProjectDatabase, transact,
} from '../../src/services/indexedDb/nativeProjectRepository';

vi.mock('../../src/services/fs/core', async original => ({
  ...await original<typeof import('../../src/services/fs/core')>(),
  getProjectDataDir: async () => '/data',
  getAssetUrlFromPath: async (path: string) => `asset://localhost${path}`,
}));
vi.mock('@tauri-apps/plugin-fs', async original => ({
  ...await original<typeof import('@tauri-apps/plugin-fs')>(),
  exists: async (path: string) => path.startsWith('/data/'),
}));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

export async function createEditorCanvas(name = '原生剪辑') {
  const root = await createNativeProject({ name, kind: 'series' });
  const { project, episodes, canvases } = await createNativeEpisode({
    projectId: root.project.id, expectedProjectEpoch: root.project.epoch, name: '第一集',
    episodeId: `e2-${crypto.randomUUID()}`, canvasId: `c2-${crypto.randomUUID()}`,
  });
  const [canvas] = canvases;
  const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1,
    projectId: project.id, projectEpoch: project.epoch, episodeId: canvas.episodeId,
    canvasId: canvas.id, canvasEpoch: canvas.epoch, canvasRevision: canvas.revision };
  const projects = projectNativeCatalogEntry({ dataModel: 'native', project, episodes,
    episodeIds: episodes.map(episode => episode.id), canvasIds: [canvas.id] });
  return { currentProjectId: canvas.id, projects, projectExecutionContext: context,
    projectLoadStatus: 'ready' as const, switchingProjectName: null, isCreatingProject: false,
    isReturningToStartPage: false, canvasRevision: canvas.revision };
}

async function withEditorStore<T>(store: typeof ROOTS | typeof CANVASES | typeof EXCHANGE,
  run: (store: IDBObjectStore) => Promise<T>) {
  const db = await openNativeProjectDatabase(false, {});
  if (!db) throw new Error('原生剪辑测试库未创建');
  try {
    return await transact(db, 'readwrite', {}, tx => run(tx.objectStore(store)), [store]);
  } finally { db.close(); }
}

function readRecord<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** 模拟同 ID 的画布或作品被替换，仍由真实仓储判断原窗口是否过期。 */
export async function advanceEditorEpoch(context: CanvasContext, target: 'owner' | 'canvas') {
  const id = target === 'owner' ? context.projectId : context.canvasId;
  await withEditorStore(target === 'owner' ? ROOTS : CANVASES, async store => {
    const current = await readRecord(store.get(id));
    await readRecord(store.put({ ...current, epoch: current.epoch + 1 }));
  });
}

/** 注入由其他版本写入的原生记录，不经当前版本的保存校验。 */
export async function seedEditorRecord(context: CanvasContext, record: VideoEditorProjectRecord) {
  await withEditorStore(EXCHANGE, store => readRecord(store.add({ projectId: `video-editor:${record.id}`,
    kind: 'video-editor-v1', ownerProjectId: context.projectId, canvasId: context.canvasId, record })));
}

export async function storedEditorRecord(id: string): Promise<VideoEditorProjectRecord | undefined> {
  const row = await withEditorStore(EXCHANGE, store => readRecord(store.get(`video-editor:${id}`)));
  return row?.record;
}
