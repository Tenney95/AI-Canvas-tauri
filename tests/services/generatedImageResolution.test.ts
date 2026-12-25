import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../src/services/fs/generatedImageValidation', () => ({ verifyGeneratedImage: vi.fn(async () => {}) }));
import { mediaResolution } from '../../src/components/canvas/mediaResolution';
import { buildNativeMediaCollectionCanvas } from '../../src/services/ai/nativeMedia/nativeMediaCollectionCanvas';
import { persistMediaUrlToProjectData } from '../../src/services/fileService';
import type { NativeMediaTaskRecord } from '../../src/services/indexedDb/nativeMediaTaskRepository';
import { restoreProjectRecord } from '../../src/services/storageService';
import type { BaseNodeData } from '../../src/types';
import type { CanvasDocument } from '../../src/types/project';

const io = vi.hoisted(() => ({
  open: vi.fn(), owner: 'p2-11111111-1111-4111-8111-111111111111',
  root: 'r2-11111111-1111-4111-8111-111111111111', id: 'c2-22222222-2222-4222-8222-222222222222',
}));
vi.mock('@tauri-apps/plugin-fs', async (original) => ({
  ...await original<typeof import('@tauri-apps/plugin-fs')>(), open: io.open, exists: async () => true,
}));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: async (command: string, input: { selectedPaths: string[]; destinationPath: string }) => {
    if (command === 'inspect_project_archive_assets') return input.selectedPaths.map(path => ({
      path, bytes: 24, sha256: path.startsWith('media/') ? path.slice(6, 70) : 'a'.repeat(64),
    }));
    if (command === 'download_file_streamed') return { path: input.destinationPath, totalBytes: 24 };
    throw new Error(command);
  },
}));
vi.mock('../../src/services/fs/core', async (original) => ({
  ...await original<typeof import('../../src/services/fs/core')>(),
  isTauriEnv: () => true, getNativeProjectOwner: (id: string) => id === io.id ? io.owner : undefined,
  getProjectDataDir: async () => '/project', ensureProjectDataDir: async () => '/project',
  getAssetUrlFromPath: async (path: string) => `asset://localhost${path}`,
  getConvertFileSrc: () => (path: string) => `asset://localhost${path}`,
  resolveUniqueDestPath: (dir: string, name: string) => `${dir}/${name}`, notifyProjectDiskChanged: vi.fn(),
}));
vi.mock('../../src/services/projectStore/mediaPreflight', () => ({
  readFolderMediaSelection: async () => ({
    project: { id: io.owner, storageRootRef: io.root, storageBindings: [{ rootRef: io.root }] },
    canvas: { id: io.id, storageRootRef: io.root },
  }),
}));

// Only the PNG signature and IHDR dimensions should be needed, even with short reads.
function pngHeader(width: number, height: number) {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return readableFile(bytes);
}

function readableFile(bytes: Uint8Array) {
  let offset = 0;
  return {
    read: async (buffer: Uint8Array) => {
      const chunk = bytes.subarray(offset, offset + Math.min(11, buffer.length));
      buffer.set(chunk);
      offset += chunk.length;
      return chunk.length || null;
    },
    close: vi.fn(),
  };
}
beforeEach(() => {
  io.open.mockReset().mockImplementation(async (path: string) =>
    path.includes('/media/b') ? pngHeader(832, 1216) : pngHeader(1536, 1024));
});

const nonce = process.env.IMAGE_SIZE_NONCE ?? 'generated';
async function restore(nodes: unknown[]) {
  const project = await restoreProjectRecord({ id: io.id, name: '项目', createdAt: 1, updatedAt: 1, nodes, edges: [] });
  return (project.nodes as { data: BaseNodeData }[]).map(node => node.data);
}

it.each([1, 2])('shows the original pixels of each of %i generated images after delivery and reopen', async count => {
  const canvas: CanvasDocument = {
    id: io.id, projectId: io.owner, storageRootRef: io.root, epoch: 1, revision: 1, revisionScope: 'project',
    episodeId: null, edges: [], groups: [], nodes: [{ id: 'target', type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image', label: nonce, imageWidth: 2048, imageHeight: 2048, nodeWidth: 280, nodeHeight: 280 } }],
  };
  const record = { operationId: crypto.randomUUID(), nodeId: 'target', category: 'image',
    localResults: ['a', 'b'].slice(0, count).map(key => ({ category: 'image', bytes: 24, sha256: key.repeat(64),
      relativePath: `media/${key.repeat(64)}.png` })) } as NativeMediaTaskRecord;
  const { nodes } = buildNativeMediaCollectionCanvas(canvas, record);
  for (const snapshot of [nodes, structuredClone(nodes)]) {
    const data = await restore(snapshot);
    const labels = data.map(item => mediaResolution(item, false));
    expect(labels).toEqual(['1536 × 1024', '832 × 1216'].slice(0, count));
    expect(data[0]).toMatchObject({ label: nonce, nodeWidth: 280, nodeHeight: 280 });
    expect(snapshot[0]).not.toHaveProperty('data.imageWidth');
    if (process.env.IMAGE_SIZE_NONCE) console.info(data[0].label, labels);
  }
});

const oldImage = { type: 'ai-image', label: '生成图像', relativePath: '生成图像.png', storageRootRef: io.root,
  imageUrl: '生成图像.png', artifactId: `native-media-${crypto.randomUUID()}`, nativeRootImage: { bytes: 24, sha256: 'a'.repeat(64) } };

it.each(['ai-image', 'source-image'])('recovers incomplete %s results without rereading known dimensions', async type => {
  const [generated, upload, known] = await restore([{ data: { ...oldImage, type, imageWidth: 0 } },
    { data: { type: 'source-image', label: '上传', relativePath: 'upload.png', assetId: 'upload', imageWidth: 2048, imageHeight: 2048 } },
    { data: { ...oldImage, imageWidth: 640, imageHeight: 480 } }]);
  expect(mediaResolution(generated, false)).toBe('1536 × 1024');
  expect(mediaResolution(upload, false)).toBe('2048 × 2048');
  expect(mediaResolution(known, false)).toBe('640 × 480');
  expect(io.open).toHaveBeenCalledExactlyOnceWith('/project/生成图像.png', { read: true });
});

it('does not read a file rejected by the project identity check', async () => {
  const [data] = await restore([{ data: { ...oldImage, nativeRootImage: { bytes: 24, sha256: 'c'.repeat(64) } } }]);
  expect(data.imageUrl).toBeUndefined();
  expect(mediaResolution(data, false)).toBeUndefined();
  expect(io.open).not.toHaveBeenCalled();
});

it('keeps the preview without a badge when the original header is invalid', async () => {
  const invalid = pngHeader(0, 1);
  io.open.mockResolvedValueOnce(invalid);
  const [data] = await restore([{ data: oldImage }]);
  expect(data.imageUrl).toBe('asset://localhost/project/生成图像.png');
  expect(mediaResolution(data, false)).toBeUndefined();
  expect(invalid.close).toHaveBeenCalledOnce();
});

it('uses actual dimensions for ordinary saved results and tolerates unavailable metadata', async () => {
  const save = () => persistMediaUrlToProjectData('https://fixture.example/image.png', 'legacy', 'ai-image', nonce);
  expect(await save()).toMatchObject({ width: 1536, height: 1024 });
  io.open.mockRejectedValueOnce(new Error('header unavailable'));
  const saved = await save();
  expect(saved.mediaUrl).toContain(nonce);
  expect(saved.width).toBeUndefined();
});

it('honors cancellation while reading dimensions', async () => {
  const controller = new AbortController();
  const header = pngHeader(640, 480);
  header.close.mockImplementation(() => controller.abort());
  io.open.mockResolvedValueOnce(header);
  await expect(persistMediaUrlToProjectData('https://fixture.example/image.png', 'legacy', 'ai-image', nonce,
    { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

it('reads a JPEG past its application segment when an extensionless URL defaults to .png', async () => {
  const jpeg = new Uint8Array(61);
  jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0, 36]);
  jpeg.set([0xff, 0xc0, 0, 17, 8, 3, 0, 4, 0, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0, 0xff, 0xd9], 40);
  io.open.mockResolvedValueOnce(readableFile(jpeg));
  const saved = await persistMediaUrlToProjectData('https://fixture.example/result?id=1', 'legacy', 'ai-image', nonce);
  expect(saved.filePath).toMatch(/\.png$/);
  expect(saved).toMatchObject({ width: 1024, height: 768 });
});
