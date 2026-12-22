/** 隔离 IndexedDB，原生回执只提供文件身份。既不访问桌面工程，也不向模型提交请求。 */
import { act, createElement } from 'react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes, text } from '../components/reactHostRenderer';
import * as db from '../../src/services/indexedDbService';
import { createNativeProject } from '../../src/services/indexedDb/nativeProjectRepository';
import { captureNativeProjectArchive } from '../../src/services/projectTransfer/nativeProjectArchiveService';
import { useAppStore } from '../../src/store/useAppStore';
import OutputHistoryPanel from '../../src/components/OutputHistoryPanel';
import { PROJECT_DISK_CHANGED_EVENT } from '../../src/services/fs/core';
import { setLocale } from '../../src/i18n';
import type { OutputHistoryEntry } from '../../src/types';

const io = vi.hoisted(() => ({
  display: vi.fn(), read: vi.fn(), staged: vi.fn(), intents: vi.fn(), restore: vi.fn(), tasks: vi.fn(),
}));
vi.mock('../../src/services/indexedDb/nativeOutputHistory', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeOutputHistory')>(), readNativeOutputHistory: io.read,
}));
vi.mock('../../src/services/indexedDb/nativeMediaTaskRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeMediaTaskRepository')>(), listNativeMediaTasks: io.tasks,
}));
vi.mock('../../src/services/ai/nativeMedia/nativeMediaDisplay', async (original) => ({
  ...await original<typeof import('../../src/services/ai/nativeMedia/nativeMediaDisplay')>(),
  createNativeMediaDisplayResolver: () => Object.assign(io.display, { directory: async () => 'C:/fixture' }),
}));
vi.mock('../../src/services/fs/trash', async (original) => ({
  ...await original<typeof import('../../src/services/fs/trash')>(),
  nativeGeneratedMediaTrashState: io.staged, restoreNativeGeneratedMediaFromTrash: io.restore,
}));
vi.mock('../../src/services/fs/undoTrashJournal', async (original) => ({
  ...await original<typeof import('../../src/services/fs/undoTrashJournal')>(), listNativeMediaTrashIntents: io.intents,
}));
vi.mock('framer-motion', async (original) => ({
  ...await original<typeof import('framer-motion')>(), motion: { div: 'div' },
}));

async function fixture() {
  const { project, canvas } = await createNativeProject({ name: '已暂存成片' });
  const canvasId = canvas!.id, ownerProjectId = project.id, rootRef = project.storageRootRef;
  const operationId = crypto.randomUUID(), artifactId = `native-media-${operationId}`;
  const relativePath = `生成视频_${process.env.OUTPUT_HISTORY_TEST_NONCE ?? operationId}.mp4`, id = `hist-native-${canvasId}-${operationId}-0`;
  const file = { relativePath, bytes: 17, sha256: '1'.repeat(64), storage: 'project-root-video-v1', category: 'video' };
  const entry: OutputHistoryEntry = { id, projectId: canvasId, nodeId: 'original-node', nodeType: 'ai-video', nodeLabel: '生成视频',
    prompt: '旧任务的原始提示词', output: relativePath, mediaUrl: relativePath, timestamp: 1, model: 'video', provider: 'fixture', status: 'success' };
  const intent = { artifactId, originalRelativePath: relativePath, projectId: ownerProjectId, canvasId, nodeId: entry.nodeId, rootRef,
    bytes: file.bytes, sha256: file.sha256, stagedName: `native-video-${crypto.randomUUID()}.mp4` };
  io.tasks.mockResolvedValue([{ operationId, canvasId, resultRootRef: rootRef, localResults: [file], status: 'delivered',
    category: 'video', providerConfigId: 'fixture', createdAt: 1 }]);
  io.read.mockResolvedValue([{ entry, ownerProjectId, rootRef, ...file }]);
  io.intents.mockResolvedValue([intent]);
  io.staged.mockResolvedValue(intent);
  io.display.mockResolvedValue({ relativePath, url: 'asset://verified', filePath: `C:/fixture/${relativePath}` });
  return { id, canvasId, ownerProjectId, entry, artifactId, rootRef, relativePath };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
});
afterEach(() => vi.unstubAllGlobals());

it('生成视频已暂存，首次读取历史也能保留记录，原位有同名文件不能误显示', async () => {
  const { id, canvasId, relativePath, entry } = await fixture();
  const page = () => db.getHistoryEntriesPage(canvasId, 16);
  expect((await page()).records).toMatchObject([{ id, prompt: entry.prompt, relativePath, output: '', mediaUrl: undefined, filePath: undefined }]);
  expect(io.display).not.toHaveBeenCalled();
  if (process.env.OUTPUT_HISTORY_TEST_NONCE) console.info('staged history', (await page()).records[0].relativePath);
  io.staged.mockResolvedValue(undefined);
  io.display.mockRejectedValueOnce(new Error('同名文件摘要不匹配'));
  expect((await page()).records).toMatchObject([{ id, output: '', mediaUrl: undefined, filePath: undefined }]);
  expect((await page()).records).toMatchObject([{ id, mediaUrl: 'asset://verified', filePath: `C:/fixture/${relativePath}` }]);
});

it('新归档拒绝用同名文件替代已在项目回收站的成片', async () => {
  const { ownerProjectId } = await fixture();
  await expect(captureNativeProjectArchive(ownerProjectId, { followRootImageRenames: true })).rejects.toThrow('回收站的生成视频');
});

it('16 条裁剪后，已打开的面板仅补充原文件恢复入口，恢复不重建被消费的内容', async () => {
  const { id, canvasId, entry, relativePath, artifactId } = await fixture();
  io.staged.mockResolvedValueOnce(undefined);
  await db.getHistoryEntriesPage(canvasId, 16);
  for (let i = 0; i < 16; i++) {
    await db.putHistoryEntry({ ...entry, id: 'new-' + i, nodeType: 'ai-text', timestamp: i + 2, prompt: '', output: '较新的记录' });
  }
  expect((await db.getHistoryEntriesPage(canvasId, 16)).records.map((record) => record.id)).not.toContain(id);
  const events = Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() });
  vi.stubGlobal('window', events);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const renderer = createHostRenderer(), container = node('root'), root = renderer.createRoot(container);
  const restoreButton = () => nodes(container).find((item) => item.type === 'button' && text(item).includes('恢复原文件'));
  setLocale('zh-CN');
  useAppStore.setState({ historyPanelOpen: true, currentProjectId: canvasId, historyProjectId: canvasId,
    config: { ...useAppStore.getInitialState().config, outputHistoryPinned: true }, loadHistoryFromDb: vi.fn(), showToast: vi.fn() });
  io.restore.mockResolvedValue(true);
  const intent = await io.staged();
  io.staged.mockClear().mockResolvedValue(undefined);
  try {
    await act(async () => { renderer.updateContainer(createElement(OutputHistoryPanel), root, null); });
    await act(async () => { await vi.waitFor(() => expect(io.staged).toHaveBeenCalled()); });
    expect(restoreButton()).toBeUndefined();
    io.staged.mockClear().mockResolvedValue(intent);
    await act(async () => {
      events.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
      await vi.waitFor(() => expect(io.staged).toHaveBeenCalled());
    });
    expect(restoreButton()).toBeDefined();
    expect(text(container)).toContain(relativePath);
    expect(text(container)).not.toContain(entry.prompt);
    await act(async () => { (restoreButton()!.props.onClick as () => void)(); });
    await vi.waitFor(() => expect(io.restore).toHaveBeenCalledWith(expect.any(Function), artifactId, expect.any(Function)));
    expect((await db.getHistoryEntriesPage(canvasId, 16)).records.map((record) => record.id)).not.toContain(id);
  } finally {
    await act(async () => { renderer.updateContainer(null, root, null); });
  }
});
