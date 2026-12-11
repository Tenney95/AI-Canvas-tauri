/** 普通生成文件转摘要副本；原生IO均为固定替身。 */
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const io = vi.hoisted(() => ({ invoke: vi.fn(), persist: vi.fn(), root: 'C:/fixture', published: [] as Array<{ path: string; bytes: number; sha256: string }>, loseReply: false, failPublish: false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: io.invoke }));
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: async () => io.published.length > 0 }));
vi.mock('../../../src/services/fileService', () => ({ getProjectDataDir: async () => io.root, persistMediaUrlToProjectData: io.persist,
  getRelativeAssetPath: (path: string, root: string) => path.startsWith(root + '/') ? path.slice(root.length + 1) : null }));
import { captureNativeMediaLocalResult, readNativeMediaLocalResult } from '../../../src/services/ai/nativeMedia/nativeMediaLocalResult';
import { persistNativeMediaResult } from '../../../src/services/ai/nativeMedia/nativeMediaResultPersistence';
const hash = 'a'.repeat(64);

it('retains one human-named video at the authorized root and re-verifies before replay', async () => {
  const relativePath = 'E01-01｜台灯下.mp4';
  io.persist.mockResolvedValueOnce({ filePath: `C:/fixture/${relativePath}` });
  const output = await persistNativeMediaResult('https://fixture.example/result', 'original-canvas', {
    category: 'video', label: 'E01-01｜台灯下', missingFileMessage: '原视频未保存', namedRootVideo: true,
  });
  expect(output).toEqual({ category: 'video', relativePath, bytes: 12, sha256: hash, storage: 'project-root-video-v1' });
  expect(io.persist).toHaveBeenCalledOnce();
  await expect(readNativeMediaLocalResult('original-canvas', output)).resolves.toBeUndefined();
  io.invoke.mockResolvedValueOnce([{ path: relativePath, bytes: 12, sha256: 'b'.repeat(64) }]);
  await expect(readNativeMediaLocalResult('original-canvas', output)).rejects.toThrow('已变化');
  expect(io.invoke.mock.calls.every(([command]) => command === 'inspect_project_archive_assets')).toBe(true);
  expect(io.published).toEqual([]);
});

it('rejects external or nested candidates in named video mode without falling back to another copy', async () => {
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/other/same.mp4', 'project-root-video-v1')).rejects.toThrow('原项目');
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/other/same.mp4', 'project-root-video-v1')).rejects.toThrow('根目录');
  expect(io.published).toEqual([]);
  const legacy = await captureNativeMediaLocalResult('original-canvas', 'C:/fixture/old.mp4');
  expect(legacy.relativePath).toBe(`imports/retained-${hash}/${hash}.mp4`);
});

it.each(['png', 'jpeg', 'gif', 'svg'])('保留一份按节点命名的根目录图片（%s）并在续查时核对摘要', async (extension) => {
  const label = '傻狍子';
  const relativePath = `${label}.${extension}`;
  const url = 'https://fixture.example/result';
  io.persist.mockResolvedValueOnce({ filePath: `C:/fixture/${relativePath}` });

  const output = await persistNativeMediaResult(url, 'original-canvas', {
    category: 'image', label, missingFileMessage: '原图片未保存', namedRootImage: true,
  });

  expect(io.persist).toHaveBeenCalledExactlyOnceWith(url, 'original-canvas', 'ai-image', label, { namedRootImage: true });
  expect(output).toEqual({ category: 'image', relativePath, bytes: 12, sha256: hash, storage: 'project-root-image-v1' });
  await expect(readNativeMediaLocalResult('original-canvas', output)).resolves.toBeUndefined();
  io.invoke.mockResolvedValueOnce([{ path: relativePath, bytes: 12, sha256: 'b'.repeat(64) }]);
  await expect(readNativeMediaLocalResult('original-canvas', output)).rejects.toThrow('已变化');
  expect(io.invoke.mock.calls.every(([command]) => command === 'inspect_project_archive_assets')).toBe(true);
  expect(io.published).toEqual([]);
});

it('拒绝项目外、子目录或媒体类型错误的命名图片，不发布副本', async () => {
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/other/图片.png', 'project-root-image-v1')).rejects.toThrow('原项目');
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/other/图片.png', 'project-root-image-v1')).rejects.toThrow('根目录');
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/图片.mp4', 'project-root-image-v1')).rejects.toThrow('根目录');
  expect(io.invoke.mock.calls.some(([command]) => command === 'publish_project_import_assets')).toBe(false);
  expect(io.published).toEqual([]);
});

beforeEach(() => {
  io.root = 'C:/fixture'; io.published = []; io.loseReply = false; io.failPublish = false; io.invoke.mockReset(); io.persist.mockReset();
  io.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === 'publish_project_import_assets') {
      if (io.failPublish) throw new Error('项目素材超出项目目录');
      const assets = args.assets as Array<{ destinationPath: string }>;
      io.published = [{ path: assets[0].destinationPath, bytes: 12, sha256: hash }];
      if (io.loseReply) throw new Error('response lost');
      return undefined;
    }
    if (command === 'inspect_project_archive_assets') return args.assetsDir === 'C:/fixture' && args.selectedPaths
      ? (args.selectedPaths as string[]).map((path) => ({ path, bytes: 12, sha256: hash })) : io.published;
    throw new Error(`unexpected ${command}`);
  });
});

it('with a disposable real directory and mocked provider/IPC there is exactly one video on disk', async () => {
  const relativePath = 'E01-03｜挨在一起唱完.mp4';
  const root = await mkdtemp(join(tmpdir(), 'ai-canvas-video-proof-'));
  const path = join(root, relativePath);
  io.root = root.replace(/\\/g, '/');
  try {
    io.persist.mockImplementationOnce(async () => {
      await writeFile(path, 'fixed synthetic video bytes', { flag: 'wx' });
      return { filePath: `${io.root}/${relativePath}` };
    });
    io.invoke.mockImplementation(async (command: string, args: { assetsDir: string; selectedPaths: string[] }) => {
      expect(command).toBe('inspect_project_archive_assets');
      expect(args).toEqual({ assetsDir: io.root, selectedPaths: [relativePath] });
      const bytes = await readFile(path);
      return [{ path: relativePath, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }];
    });
    const output = await persistNativeMediaResult('https://fixture.example/never-requested', 'fixture-canvas', {
      category: 'video', label: 'E01-03｜挨在一起唱完', missingFileMessage: '原视频未保存', namedRootVideo: true,
    });
    expect(await readdir(root)).toEqual([relativePath]);
    await expect(readNativeMediaLocalResult('fixture-canvas', output)).resolves.toBeUndefined();
    await writeFile(path, 'replacement of different bytes');
    await expect(readNativeMediaLocalResult('fixture-canvas', output)).rejects.toThrow('已变化');
    expect(await readdir(root)).toEqual([relativePath]);
  } finally {
    await unlink(path).catch(() => undefined);
    await rmdir(root);
  }
});
it('Rust发布失败时不返回伪造的摘要产物，修复路径后只重试冻结同一原文件', async () => {
  io.failPublish = true;
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/原媒体产物_1.png')).rejects.toThrow('超出项目目录');
  expect(io.published).toEqual([]);
  io.failPublish = false;
  const result = await captureNativeMediaLocalResult('original-canvas', 'C:/fixture/原媒体产物_1.png');
  expect(result).toEqual({ relativePath: `imports/retained-${hash}/${hash}.png`, bytes: 12, sha256: hash });
  const attempts = io.invoke.mock.calls.filter(([command]) => command === 'publish_project_import_assets');
  expect(attempts).toHaveLength(2);
  expect(attempts[0][1]).toEqual(attempts[1][1]);
  expect(attempts[1][1]).toMatchObject({ operationId: `retained-${hash}`, assets: [expect.objectContaining({ path: '原媒体产物_1.png', bytes: 12, sha256: hash })] });
  await expect(readNativeMediaLocalResult('original-canvas', result)).resolves.toBeUndefined();
});
it('普通命名的已下载文件冻结为可重启摘要引用，丢失发布响应只核验复用', async () => {
  io.loseReply = true;
  const result = await captureNativeMediaLocalResult('original-canvas', 'C:/fixture/output-1.mp3');
  expect(result).toEqual({ relativePath: `imports/retained-${hash}/${hash}.mp3`, bytes: 12, sha256: hash });
  expect(await captureNativeMediaLocalResult('original-canvas', 'C:/fixture/output-1.mp3')).toEqual(result);
  expect(io.invoke.mock.calls.filter(([command]) => command === 'publish_project_import_assets')).toHaveLength(1);
  await expect(readNativeMediaLocalResult('original-canvas', result)).resolves.toBeUndefined();
});
it('已有摘要目录被替换时拒绝复用，源文件不被覆盖或删除', async () => {
  io.published = [{ path: `${hash}.mp3`, bytes: 12, sha256: 'b'.repeat(64) }];
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/output-1.mp3')).rejects.toThrow('未覆盖');
  expect(io.invoke.mock.calls.some(([command]) => command === 'publish_project_import_assets')).toBe(false);
});
it('同一字节通过不同扩展名下载时复用首个摘要副本，不覆盖目录', async () => {
  io.published = [{ path: `${hash}.mp3`, bytes: 12, sha256: hash }];
  expect(await captureNativeMediaLocalResult('original-canvas', 'C:/fixture/same-bytes.wav')).toEqual({
    relativePath: `imports/retained-${hash}/${hash}.mp3`, bytes: 12, sha256: hash });
  expect(io.invoke.mock.calls.some(([command]) => command === 'publish_project_import_assets')).toBe(false);
});
it('旧media摘要路径继续读取，项目外路径拒绝冻结', async () => {
  expect(await captureNativeMediaLocalResult('original-canvas', `C:/fixture/media/${hash}.mp3`)).toEqual({ relativePath: `media/${hash}.mp3`, bytes: 12, sha256: hash });
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/other/output.mp3')).rejects.toThrow('原项目');
});
it('已声明摘要的路径被改写时失败，不把替换内容当作普通下载重绑', async () => {
  await expect(captureNativeMediaLocalResult('original-canvas', `C:/fixture/media/${'b'.repeat(64)}.mp3`)).rejects.toThrow('替换内容');
  expect(io.invoke.mock.calls.some(([command]) => command === 'publish_project_import_assets')).toBe(false);
});

it('保存单个音轨时向原画布传递鉴权和取消信号，再冻结实际文件内容', async () => {
  const url = 'https://fixture.example/result';
  const transfer = { signal: new AbortController().signal, assertCurrent: vi.fn(),
    mediaDownloadAccess: { providerConfigId: 'fixture', origin: 'https://fixture.example', auth: { type: 'bearer' as const } } };
  io.persist.mockResolvedValueOnce({ filePath: 'C:/fixture/output-1.flac' });

  await expect(persistNativeMediaResult(url, 'original-canvas', { ...transfer, category: 'audio',
    label: '原音乐音轨 1', missingFileMessage: '原音轨未保存' }))
    .resolves.toEqual({ category: 'audio', relativePath: `imports/retained-${hash}/${hash}.flac`, bytes: 12, sha256: hash });
  expect(io.persist).toHaveBeenCalledExactlyOnceWith(url, 'original-canvas', 'ai-audio', '原音乐音轨 1', transfer);
});

it('仅返回结果 URL 时使用调用方错误并且不尝试冻结', async () => {
  const url = 'https://fixture.example/result';
  io.persist.mockResolvedValueOnce({ mediaUrl: url, sourceUrl: url });

  await expect(persistNativeMediaResult(url, 'original-canvas', { category: 'video',
    label: '原视频', missingFileMessage: '原视频未保存' })).rejects.toThrow('原视频未保存');
  expect(io.invoke).not.toHaveBeenCalled();
});

it('摘要核验期间取消时不会把已经落盘的文件返回为本轮产物', async () => {
  const controller = new AbortController();
  const reason = new DOMException('取消此次取回', 'AbortError');
  const relativePath = `media/${hash}.png`;
  io.persist.mockResolvedValueOnce({ filePath: `C:/fixture/${relativePath}` });
  io.invoke.mockImplementationOnce(async () => {
    controller.abort(reason);
    return [{ path: relativePath, bytes: 12, sha256: hash }];
  });

  await expect(persistNativeMediaResult('https://fixture.example/result', 'original-canvas', { category: 'image',
    label: '原图片', missingFileMessage: '原图片未保存', signal: controller.signal })).rejects.toBe(reason);
  expect(io.invoke).toHaveBeenCalledExactlyOnceWith('inspect_project_archive_assets',
    { assetsDir: 'C:/fixture', selectedPaths: [relativePath] });
});
