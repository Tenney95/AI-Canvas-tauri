import { beforeEach, expect, it, vi } from 'vitest';
import type { VideoEditorClip, VideoEditorProjectRecord } from '../../src/types/videoEditor';
import { prepareNativeVideoEditorRecord, restoreNativeVideoEditorRecord } from '../../src/services/nativeVideoEditorMedia';

const io = vi.hoisted(() => ({
  copy: vi.fn(), save: vi.fn(), metadata: vi.fn(), lstat: vi.fn(), exists: vi.fn(), guard: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: io.exists, lstat: io.lstat, stat: io.lstat }));
vi.mock('../../src/services/fileService', () => ({
  getProjectDataDir: async () => '/project', getNativeProjectOwner: () => 'owner',
  joinPath: (...parts: string[]) => parts.join('/'), getAssetUrlFromPath: async (path: string) => 'asset://localhost' + path,
  copyFileToProjectData: io.copy, saveBinaryToProjectData: io.save,
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({ readNativeOutputHistoryTarget: io.metadata }));
vi.mock('../../src/services/fs/assetIndex', () => ({
  getRelativeAssetPath: (path: string, root: string) => path.startsWith(root + '/') ? path.slice(root.length + 1) : undefined,
  resolveIndexedAssetPath: vi.fn(),
}));

const child = 'r2-33333333-3333-4333-8333-333333333333';
const directory = '/project/roots/' + child;
const frame = (patch: Partial<VideoEditorClip>): VideoEditorProjectRecord => ({
  id: 'canvas::node', projectId: 'canvas', nodeId: 'node', name: '剪辑', createdAt: 1, updatedAt: 1, schemaVersion: 1,
  tracks: [{ id: 'track', kind: 'video', name: '视频', clips: [{
    id: 'clip', kind: 'video', fileName: 'clip.mp4', timelineStart: 0, sourceIn: 0, sourceOut: 1, ...patch,
  }] }],
});

beforeEach(() => {
  vi.resetAllMocks();
  io.metadata.mockResolvedValue({ project: { id: 'owner', storageRootRef: 'main',
    storageBindings: [{ rootRef: 'main' }, { rootRef: child }] }, canvas: { id: 'canvas' } });
  io.lstat.mockImplementation(async (path: string) => ({ isFile: path.endsWith('.mp4'), isDirectory: !path.endsWith('.mp4'), size: 12 }));
  io.exists.mockResolvedValue(true);
  io.copy.mockResolvedValue({ filePath: '/project/clip_1.mp4' });
});

it('剪辑沿用已登记的作品子根原件，重复保存及恢复不改资产身份', async () => {
  const filePath = directory + '/media/clip.mp4';
  const prepared = await prepareNativeVideoEditorRecord(frame({ filePath, assetId: 'existing' }), io.guard);
  expect(io.copy).not.toHaveBeenCalled();
  expect(prepared.tracks[0].clips[0]).toMatchObject({ relativePath: 'media/clip.mp4', storageRootRef: child, assetId: 'existing' });
  expect(prepared.tracks[0].clips[0]).not.toHaveProperty('filePath');
  const restored = await restoreNativeVideoEditorRecord(prepared, io.guard);
  expect(restored.tracks[0].clips[0]).toMatchObject({ filePath, sourceUrl: 'asset://localhost' + filePath });
  expect(await prepareNativeVideoEditorRecord(restored, io.guard)).toEqual(prepared);
  expect(io.copy).not.toHaveBeenCalled();
});

it('剪辑禁止把陌生子根、链接、伪造的根相对路径当作原件', async () => {
  const path = directory + '/clip.mp4';
  await expect(prepareNativeVideoEditorRecord(frame({ filePath: path.replace('33333333', '44444444') }), io.guard)).rejects.toThrow();
  await expect(restoreNativeVideoEditorRecord(frame({ relativePath: 'roots/' + child + '/clip.mp4' }), io.guard)).rejects.toThrow();
  io.lstat.mockResolvedValue({ isDirectory: true, fileAttributes: 0x400 });
  await expect(prepareNativeVideoEditorRecord(frame({ filePath: path }), io.guard)).rejects.toThrow();
  await expect(restoreNativeVideoEditorRecord(frame({ relativePath: 'clip.mp4', storageRootRef: child }), io.guard)).rejects.toThrow();
  expect(io.copy).not.toHaveBeenCalled();
});

it('外部导入和内嵌媒体启用内容去重，保留校验后的实际根', async () => {
  io.copy.mockResolvedValue({ filePath: directory + '/clip.mp4' });
  const result = await prepareNativeVideoEditorRecord(frame({ filePath: '/source/clip.mp4', assetId: 'foreign' }), io.guard);
  expect(io.copy).toHaveBeenCalledWith('/source/clip.mp4', 'canvas',
    expect.objectContaining({ deduplicateByContent: true, reuseExistingProjectFile: true, assertCurrent: io.guard }));
  expect(result.tracks[0].clips[0]).toMatchObject({ relativePath: 'clip.mp4', storageRootRef: child });
  expect(result.tracks[0].clips[0]).not.toHaveProperty('assetId');
  io.save.mockResolvedValue({ filePath: '/project/clip.mp4' });
  await prepareNativeVideoEditorRecord(frame({ sourceUrl: 'data:video/mp4;base64,AQID' }), io.guard);
  expect(io.save).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), 'canvas', 'clip.mp4',
    expect.objectContaining({ deduplicateByContent: true, assertCurrent: io.guard, throwOnError: true }));
});
