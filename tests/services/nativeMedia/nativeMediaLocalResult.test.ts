/** 核对普通生成文件的摘要发布、旧路径读取及暂存清理。 */
vi.mock('../../../src/services/fs/generatedImageValidation', () => ({ verifyGeneratedImage: vi.fn(async () => {}) }));
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const io = vi.hoisted(() => ({ invoke: vi.fn(), persist: vi.fn(), copy: vi.fn(), remove: vi.fn(), directory: vi.fn(), root: 'C:/fixture', directories: new Set<string>(),
  published: [] as Array<{ path: string; bytes: number; sha256: string }>, loseReply: false, failPublish: false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: io.invoke }));
vi.mock('@tauri-apps/api/path', () => ({ appDataDir: async () => 'C:/appdata' }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async (path: string) => io.directories.has(path) || io.published.some((row) => `${io.root}/${row.path}` === path),
  mkdir: async (path: string) => { io.directories.add(path); },
  lstat: async (path: string) => ({ isDirectory: io.directories.has(path), isFile: !io.directories.has(path), isSymlink: false, size: 12 }),
  readDir: async () => io.published.map((row) => ({ name: row.path.split('/').pop() })),
  remove: io.remove,
}));
vi.mock('../../../src/services/fileService', () => ({ getProjectDataDir: io.directory, persistMediaUrlToProjectData: io.persist,
  ensureProjectDataDir: io.directory, copyLocalFileStreamed: io.copy, notifyProjectDiskChanged: vi.fn(), joinPath: (...parts: string[]) => parts.join('/'),
  getRelativeAssetPath: (path: string, root: string) => path.startsWith(root + '/') ? path.slice(root.length + 1) : null }));
import { captureNativeMediaLocalResult, NativeMediaResultMissingError, readNativeMediaLocalResult } from '../../../src/services/ai/nativeMedia/nativeMediaLocalResult';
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

it('distinguishes a missing retained video from transient root lookup or changed bytes', async () => {
  const file = { relativePath: 'shot.mp4', bytes: 12, sha256: hash, storage: 'project-root-video-v1' as const };
  const read = () => readNativeMediaLocalResult('canvas', file, { retryVideoDownload: true });
  io.directory.mockRejectedValueOnce(new Error('存储探测繁忙'));
  await read();
  expect(io.directory).toHaveBeenCalledTimes(2);
  expect(io.invoke).toHaveBeenCalledOnce();
  io.invoke.mockResolvedValueOnce([{ ...file, path: file.relativePath, bytes: 13 }]);
  await expect(read()).rejects.not.toBeInstanceOf(NativeMediaResultMissingError);
  io.invoke.mockResolvedValueOnce([]);
  await expect(read()).rejects.toBeInstanceOf(NativeMediaResultMissingError);
  expect(io.persist).not.toHaveBeenCalled();
});

it('rejects external or nested candidates in named video mode without falling back to another copy', async () => {
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/other/same.mp4', 'project-root-video-v1')).rejects.toThrow('原项目');
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/other/same.mp4', 'project-root-video-v1')).rejects.toThrow('根目录');
  expect(io.published).toEqual([]);
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/fixture/old.mp4')).rejects.toThrow('本轮暂存');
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
  io.directory.mockReset().mockImplementation(async () => io.root);
  io.root = 'C:/fixture'; io.published = []; io.loseReply = false; io.failPublish = false; io.invoke.mockReset(); io.persist.mockReset();
  io.directories.clear(); io.remove.mockReset(); io.copy.mockReset();
  io.copy.mockImplementation(async (_source: string, target: string) => {
    if (io.failPublish) throw new Error('项目素材超出项目目录');
    io.published.push({ path: target.slice(io.root.length + 1), bytes: 12, sha256: hash });
    if (io.loseReply) throw new Error('response lost');
    return { path: target, totalBytes: 12 };
  });
  io.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === 'inspect_project_archive_assets') {
      return (args.selectedPaths as string[]).flatMap((path) => {
        if (args.assetsDir === io.root && path.startsWith('media/')) return io.published.filter((file) => file.path === path);
        return [{ path, bytes: 12, sha256: hash }];
      });
    }
    throw new Error(`unexpected ${command}`);
  });
});

it.each([true, false])('rechecks a busy native video root after transfer without repeating persistence (named=%s)', async (namedRootVideo) => {
  if (namedRootVideo) io.persist.mockResolvedValueOnce({ filePath: 'C:/fixture/video.mp4' });
  else stageSave('video.mp4');
  io.directory.mockRejectedValueOnce(new Error('存储探测繁忙，请稍后重试'));
  const result = await persistNativeMediaResult('https://fixture.example/result.mp4', 'canvas', {
    category: 'video', label: 'video', missingFileMessage: '原视频未保存', namedRootVideo,
  });
  expect(result.sha256).toBe(hash);
  expect(io.persist).toHaveBeenCalledOnce();
  expect(io.copy).toHaveBeenCalledTimes(namedRootVideo ? 0 : 1);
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
function stageSave(fileName: string) {
  io.persist.mockImplementation(async (_url, _project, _prefix, _label, options) => {
    const stage = options.nativeResultStaging;
    const filePath = `${stage.directory}/${fileName}`;
    await stage.rememberFile(filePath);
    return { filePath };
  });
}

const saveAudio = () => persistNativeMediaResult('https://fixture.example/result', 'original-canvas', {
  category: 'audio', label: '音轨', missingFileMessage: '原音轨未保存',
});

it('发布失败时不返回伪造的摘要产物，修复后重试只写入一份受控媒体', async () => {
  stageSave('原媒体产物_1.wav');
  io.failPublish = true;
  await expect(saveAudio()).rejects.toThrow('超出项目目录');
  expect(io.published).toEqual([]);
  io.failPublish = false;
  const result = await saveAudio();
  expect(result).toEqual({ category: 'audio', relativePath: `media/${hash}.wav`, bytes: 12, sha256: hash });
  expect(io.copy).toHaveBeenCalledTimes(2);
  expect(io.copy).toHaveBeenLastCalledWith(expect.stringMatching(/^C:\/appdata\/native-generation-.+\/原媒体产物_1\.wav$/),
    `${io.root}/media/${hash}.wav`, expect.objectContaining({ expectedContent: { bytes: 12, sha256: hash } }));
  expect(io.published).toEqual([{ path: `media/${hash}.wav`, bytes: 12, sha256: hash }]);
  expect(io.remove.mock.calls.every(([path]) => path.startsWith('C:/appdata/native-generation-'))).toBe(true);
  await expect(readNativeMediaLocalResult('original-canvas', result)).resolves.toBeUndefined();
});
it('丢失发布响应时只核验实际存在的产物，不复制第二份', async () => {
  stageSave('output-1.mp3');
  io.loseReply = true;
  const result = await saveAudio();
  expect(result).toEqual({ category: 'audio', relativePath: `media/${hash}.mp3`, bytes: 12, sha256: hash });
  expect(await saveAudio()).toEqual(result);
  expect(io.copy).toHaveBeenCalledOnce();
  await expect(readNativeMediaLocalResult('original-canvas', result)).resolves.toBeUndefined();
});
it('已有摘要文件被替换时拒绝复用，该文件不被覆盖或删除', async () => {
  stageSave('output-1.mp3');
  io.published = [{ path: `media/${hash}.mp3`, bytes: 12, sha256: 'b'.repeat(64) }];
  await expect(saveAudio()).rejects.toThrow('未覆盖');
  expect(io.copy).not.toHaveBeenCalled();
  expect(io.remove.mock.calls.some(([path]) => path.startsWith(io.root))).toBe(false);
});
it('同一字节通过不同扩展名下载时复用首个摘要副本，不覆盖目录', async () => {
  stageSave('same-bytes.wav');
  io.published = [{ path: `media/${hash}.mp3`, bytes: 12, sha256: hash }];
  expect(await saveAudio()).toEqual({ category: 'audio', relativePath: `media/${hash}.mp3`, bytes: 12, sha256: hash });
  expect(io.copy).not.toHaveBeenCalled();
});
it('继续读取旧归档和媒体目录的摘要路径，项目外路径拒绝冻结', async () => {
  io.published = [{ path: `media/${hash}.mp3`, bytes: 12, sha256: hash }];
  expect(await captureNativeMediaLocalResult('original-canvas', `C:/fixture/media/${hash}.mp3`)).toEqual({ relativePath: `media/${hash}.mp3`, bytes: 12, sha256: hash });
  await expect(readNativeMediaLocalResult('original-canvas', { relativePath: `imports/retained-${hash}/${hash}.mp3`, bytes: 12, sha256: hash })).resolves.toBeUndefined();
  await expect(captureNativeMediaLocalResult('original-canvas', 'C:/other/output.mp3')).rejects.toThrow('原项目');
});
it('已声明摘要的路径被改写时失败，不把替换内容当作普通下载重绑', async () => {
  io.published = [{ path: `media/${'b'.repeat(64)}.mp3`, bytes: 12, sha256: hash }];
  await expect(captureNativeMediaLocalResult('original-canvas', `C:/fixture/media/${'b'.repeat(64)}.mp3`)).rejects.toThrow('替换内容');
  expect(io.invoke.mock.calls.some(([command]) => command === 'publish_project_import_assets')).toBe(false);
});

it('保存单个音轨时向原画布传递鉴权和取消信号，再冻结实际文件内容', async () => {
  const url = 'https://fixture.example/result';
  const transfer = { signal: new AbortController().signal, assertCurrent: vi.fn(),
    mediaDownloadAccess: { providerConfigId: 'fixture', origin: 'https://fixture.example', auth: { type: 'bearer' as const } } };
  stageSave('output-1.flac');

  await expect(persistNativeMediaResult(url, 'original-canvas', { ...transfer, category: 'audio',
    label: '原音乐音轨 1', missingFileMessage: '原音轨未保存' }))
    .resolves.toEqual({ category: 'audio', relativePath: `media/${hash}.flac`, bytes: 12, sha256: hash });
  expect(io.persist).toHaveBeenCalledExactlyOnceWith(url, 'original-canvas', 'ai-audio', '原音乐音轨 1',
    expect.objectContaining({ ...transfer, nativeResultStaging: expect.objectContaining({ projectId: 'original-canvas' }) }));
});

it('仅返回结果 URL 时使用调用方错误并且不尝试冻结', async () => {
  const url = 'https://fixture.example/result';
  io.persist.mockResolvedValueOnce({ mediaUrl: url, sourceUrl: url });

  await expect(persistNativeMediaResult(url, 'original-canvas', { category: 'video',
    label: '原视频', missingFileMessage: '原视频未保存' })).rejects.toThrow('原视频未保存');
  expect(io.invoke).not.toHaveBeenCalled();
});

it('写完暂存后取消只清理本轮暂存，项目产物目录不写入', async () => {
  const controller = new AbortController();
  const reason = new DOMException('取消此次取回', 'AbortError');
  io.persist.mockImplementationOnce(async (_url, _project, _prefix, _label, { nativeResultStaging }) => {
    const filePath = `${nativeResultStaging.directory}/output.flac`;
    await nativeResultStaging.rememberFile(filePath);
    controller.abort(reason);
    return { filePath };
  });
  await expect(persistNativeMediaResult('https://fixture.example/result', 'original-canvas', {
    category: 'audio', label: '音轨', missingFileMessage: '原音轨未保存', signal: controller.signal,
  })).rejects.toBe(reason);
  expect(io.copy).not.toHaveBeenCalled();
  expect(io.remove).toHaveBeenCalledWith(expect.stringMatching(/^C:\/appdata\/native-generation-.+\/output\.flac$/));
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
    label: '原图片', namedRootImage: true, missingFileMessage: '原图片未保存', signal: controller.signal })).rejects.toBe(reason);
  expect(io.invoke).toHaveBeenCalledExactlyOnceWith('inspect_project_archive_assets',
    { assetsDir: 'C:/fixture', selectedPaths: [relativePath] });
});
