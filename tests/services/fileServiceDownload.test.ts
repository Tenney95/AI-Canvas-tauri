/**
 * fileServiceDownload — 回归测试：fetchImageForCrop。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIMART_BASE_URL, CCCAPI_BASE_URL } from '../../src/constants/api';

import { verifyGeneratedImage } from '../../src/services/fs/generatedImageValidation';

vi.mock('../../src/services/fs/generatedImageValidation', () => ({ verifyGeneratedImage: vi.fn(async () => {}) }));
const mocks = vi.hoisted(() => ({
  appDataDir: vi.fn(async () => '/project/app'),
  ensureProjectDataDir: vi.fn(),
  readNativeProject: vi.fn(),
  exists: vi.fn(async (_path: string) => false),
  invoke: vi.fn(),
  isTauriEnv: vi.fn(() => true),
  notifyProjectDiskChanged: vi.fn(),
  open: vi.fn(),
  readDir: vi.fn(),
  readFile: vi.fn(),
  remove: vi.fn(),
  lstat: vi.fn(),
  retired: vi.fn(),
  resolveUniqueDestPath: vi.fn(),
  writeFile: vi.fn(),
  save: vi.fn(),
  shouldLoadNativeComfyImage: vi.fn(() => false),
  resolveMediaDownloadRequest: vi.fn(),
  requiresImageContainerValidation: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: mocks.exists,
  mkdir: vi.fn(),
  open: mocks.open,
  readDir: mocks.readDir,
  readFile: mocks.readFile,
  remove: mocks.remove,
  lstat: mocks.lstat,
  rename: vi.fn(),
  stat: vi.fn(),
  writeFile: mocks.writeFile,
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: mocks.save }));
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: vi.fn(),
  invoke: mocks.invoke,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProjectRepository')>(),
  readNativeProject: mocks.readNativeProject,
}));
vi.mock('@tauri-apps/api/path', () => ({ appDataDir: mocks.appDataDir, localDataDir: vi.fn() }));
vi.mock('../../src/services/comfyWorkflow/comfyImageSource', () => ({ shouldLoadNativeComfyImage: mocks.shouldLoadNativeComfyImage }));
vi.mock('../../src/services/ai/mediaDownloadAccess', () => ({ resolveMediaDownloadRequest: mocks.resolveMediaDownloadRequest,
  requiresImageContainerValidation: mocks.requiresImageContainerValidation }));
vi.mock('../../src/services/indexedDb/mediaRelocations', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/indexedDb/mediaRelocations')>(),
  retiredMediaPaths: mocks.retired,
}));
vi.mock('../../src/services/fs/core', () => ({
  CATEGORY_EXTENSIONS: {},
  arrayBufferToBase64: vi.fn(),
  buildNodeFileName: (label: string, ext: string) => `${label}${ext}`,
  ensureProjectDataDir: mocks.ensureProjectDataDir,
  getNativeProjectOwner: (id: string) => id === 'native-test' ? 'native-owner' : undefined,
  getAssetUrlFromPath: async (path: string) => `asset://${path}`,
  getConvertFileSrc: () => (path: string) => `asset://${path}`,
  getFileCategory: vi.fn(),
  getMimeType: vi.fn(),
  getProjectDataDir: async () => '/project/data',
  isTauriEnv: () => mocks.isTauriEnv(),
  joinPath: (...parts: string[]) => parts.join('/'),
  notifyProjectDiskChanged: mocks.notifyProjectDiskChanged,
  resolveUniqueDestPath: mocks.resolveUniqueDestPath,
  sanitizeFileName: (name: string) => name,
  sanitizeFolderName: (name: string) => name,
  stripVerbatimPrefix: (path: string) => path,
}));

import {
  copyFileToProjectData,
  downloadUrlAndSave,
  downloadModelGlb,
  fetchImageForCrop,
  MediaPersistenceError,
  persistMediaUrlToProjectData,
  resolveProjectOutputPath,
  saveBinaryToProjectData,
  saveDataUrlToProjectData,
  saveNodeOutputToFile,
} from '../../src/services/fileService';

function mockMediaDisk(initial: Record<string, Uint8Array> = {}) {
  const files = new Map(Object.entries(initial));
  mocks.exists.mockImplementation(async (path: string) => files.has(path));
  mocks.readDir.mockImplementation(async (directory: string) => [...files.keys()]
    .filter((path) => path.slice(0, path.lastIndexOf('/')) === directory)
    .map((path) => ({ name: path.slice(path.lastIndexOf('/') + 1), isFile: true, isSymlink: false })));
  mocks.lstat.mockImplementation(async (path: string) => ({ isFile: true, isSymlink: false, size: files.get(path)?.byteLength }));
  mocks.readFile.mockImplementation(async (path: string) => files.get(path));
  mocks.open.mockImplementation(async (path: string) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error('missing file');
    let position = 0;
    return {
      read: async (buffer: Uint8Array) => {
        const count = Math.min(buffer.length, bytes.length - position);
        buffer.set(bytes.subarray(position, position + count));
        position += count;
        return count || null;
      },
      close: vi.fn(),
    };
  });
  mocks.remove.mockImplementation(async (path: string) => { files.delete(path); });
  mocks.writeFile.mockImplementation(async (path: string, bytes: Uint8Array) => {
    if (files.has(path)) throw new Error('destination exists');
    files.set(path, bytes);
  });
  mocks.resolveUniqueDestPath.mockImplementation(async (directory: string, fileName: string) => {
    const dot = fileName.lastIndexOf('.');
    const base = dot > 0 ? fileName.slice(0, dot) : fileName;
    const extension = dot > 0 ? fileName.slice(dot) : '';
    const retired = await mocks.retired() as ReadonlySet<string>;
    let path = `${directory}/${fileName}`;
    for (let i = 1; files.has(path) || retired.has(path); i++) path = `${directory}/${base}_${i}${extension}`;
    return path;
  });
  return files;
}

afterEach(() => vi.unstubAllGlobals());

describe('generated GLB download boundary', () => {
  it('verifies the staged file and removes the temporary copy after reading', async () => {
    mocks.invoke.mockReset().mockResolvedValueOnce({ contentType: 'model/gltf-binary', totalBytes: 4 });
    mocks.ensureProjectDataDir.mockResolvedValue('/project/data');
    mocks.exists.mockResolvedValue(true);
    mocks.lstat.mockReset().mockImplementation(async (path: string) => path.endsWith('.glb')
      ? { isFile: true, size: 4 } : { isDirectory: true });
    const header = Uint8Array.of(103, 108, 84, 70);
    mocks.readFile.mockReset().mockResolvedValueOnce(header);
    mocks.remove.mockReset().mockResolvedValue(undefined);
    try {
      const bytes = await downloadModelGlb('native-test', 'https://cdn.example/model.glb', {});
      const destination = mocks.invoke.mock.calls[0][1].destinationPath;
      expect(bytes).toEqual(header);
      expect(mocks.readFile).toHaveBeenCalledExactlyOnceWith(destination);
      expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(destination);
    } finally {
      mocks.exists.mockResolvedValue(false);
      mocks.readFile.mockReset();
    }
  });
  it('refuses a linked model directory before transferring', async () => {
    mocks.invoke.mockReset();
    mocks.ensureProjectDataDir.mockResolvedValue('/project/data');
    mocks.lstat.mockReset().mockResolvedValueOnce({ isDirectory: true }).mockResolvedValueOnce({ isSymlink: true });
    await expect(downloadModelGlb('native-test', 'https://cdn.example/model.glb', {})).rejects.toThrow('符号链接');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it('uses the bounded native GLB mode with no explicit credentials and only cleans up a successful stage', async () => {
    mocks.lstat.mockReset().mockResolvedValue({ isDirectory: true, isSymlink: false });
    mocks.isTauriEnv.mockReturnValue(true);
    mocks.ensureProjectDataDir.mockResolvedValue('/project/data');
    mocks.remove.mockReset().mockResolvedValue(undefined);
    mocks.invoke.mockReset().mockResolvedValueOnce({ path: 'staged', contentType: 'text/html', totalBytes: 1 });
    const url = 'https://cdn.example/sample.glb?sig=temporary';
    await expect(downloadModelGlb('native-test', url, {})).rejects.toThrow('三维模型下载校验失败');
    const [command, args] = mocks.invoke.mock.calls[0];
    expect(command).toBe('download_file_streamed');
    expect(args).toMatchObject({ expectedMediaKind: 'glb', url });
    expect(args.destinationPath).toMatch(/^\/project\/data\/director\/library\/pending-model-[\da-f-]{36}\.glb$/);
    expect(args).not.toHaveProperty('downloadAccess');
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(args.destinationPath);
    mocks.invoke.mockRejectedValueOnce(new Error('failed'));
    await expect(downloadModelGlb('native-test', url, {})).rejects.toThrow('failed');
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
});

describe('fetchImageForCrop', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.isTauriEnv.mockReturnValue(true);
    mocks.shouldLoadNativeComfyImage.mockReset().mockReturnValue(false);
  });

  it('keeps the successful native image data URL without adding request headers', async () => {
    const source = 'http://127.0.0.1:8188/view?filename=result.png&type=output';
    mocks.shouldLoadNativeComfyImage.mockReturnValue(true);
    mocks.invoke.mockResolvedValue('data:image/png;base64,AQID');

    await expect(fetchImageForCrop(source)).resolves.toBe('data:image/png;base64,AQID');
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('fetch_image_data_url', { url: source });
  });

  it('fails closed with a redacted error instead of returning a rejected Comfy view URL', async () => {
    const source = 'http://127.0.0.1:8188/view?filename=result.png&token=fixture-private';
    mocks.shouldLoadNativeComfyImage.mockReturnValue(true);
    mocks.invoke.mockRejectedValue(new Error(`HTTP 403 ${source}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    try {
      const failure: unknown = await fetchImageForCrop(source).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).name).toBe('NetworkError');
      expect((failure as Error).message).toBe('ComfyUI 图片读取失败，请检查服务连接或访问权限后重试');
      expect(failure).not.toHaveProperty('cause');
      expect(warn).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(mocks.invoke).toHaveBeenCalledOnce();
    } finally { warn.mockRestore(); }
  });

  it('retains the native-only decision when configuration changes during the request', async () => {
    const source = 'https://comfy.example/proxy/view?filename=renamed.png';
    let rejectRead: (error: Error) => void = () => undefined;
    mocks.shouldLoadNativeComfyImage.mockReturnValue(true);
    mocks.invoke.mockReturnValue(new Promise<string>((_resolve, reject) => { rejectRead = reject; }));
    const task = fetchImageForCrop(source);
    mocks.shouldLoadNativeComfyImage.mockReturnValue(false);
    rejectRead(new Error('HTTP 403'));

    await expect(task).rejects.toThrow('ComfyUI 图片读取失败');
    expect(mocks.shouldLoadNativeComfyImage).toHaveBeenCalledOnce();
  });

  it('preserves the original URL fallback for ordinary remote images', async () => {
    const source = 'https://cdn.example/image.png';
    mocks.invoke.mockRejectedValue(new Error('connection unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(fetchImageForCrop(source)).resolves.toBe(source);
      expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('fetch_image_data_url', { url: source });
    } finally { warn.mockRestore(); }
  });

  it('does not invoke native HTTP for browser and local media sources', async () => {
    mocks.isTauriEnv.mockReturnValue(false);
    const source = 'http://127.0.0.1:8188/view?filename=result.png';
    await expect(fetchImageForCrop(source)).resolves.toBe(source);
    mocks.isTauriEnv.mockReturnValue(true);
    await expect(fetchImageForCrop('data:image/png;base64,AQID')).resolves.toBe('data:image/png;base64,AQID');
    await expect(fetchImageForCrop('file:///project/crop.png')).resolves.toBe('asset:///project/crop.png');
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.shouldLoadNativeComfyImage).not.toHaveBeenCalled();
  });
});

describe('GitHub 文件另存为', () => {
  it('仅在下载完整后写盘，原站断线后从加速源重新开始', async () => {
    mocks.isTauriEnv.mockReturnValue(true);
    mocks.save.mockResolvedValue('/selected/file.mp4');
    mocks.writeFile.mockReset().mockResolvedValue(undefined);
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('connection lost')).mockResolvedValue(new Response('complete'));
    vi.stubGlobal('fetch', fetcher);
    const url = 'https://github.com/example/repo/releases/download/v1/video.mp4';
    await expect(saveNodeOutputToFile({ nodeType: 'ai-video', mediaUrl: url })).resolves.toBe('/selected/file.mp4');
    expect(fetcher.mock.calls.map(([source]) => source)).toEqual([url, `https://gh-proxy.com/${url}`]);
    expect(mocks.writeFile).toHaveBeenCalledExactlyOnceWith('/selected/file.mp4', new TextEncoder().encode('complete'));
  });
});

describe('downloadUrlAndSave', () => {
  const officialImageAccess = { providerConfigId: 'relayon-image', origin: 'https://api.relayonapi.com' };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauriEnv.mockReturnValue(true);
    mocks.ensureProjectDataDir.mockResolvedValue('/project/data');
    mocks.exists.mockResolvedValue(false);
    mocks.readDir.mockReset().mockResolvedValue([]);
    mocks.readFile.mockReset();
    mocks.open.mockReset();
    mocks.remove.mockReset().mockResolvedValue(undefined);
    mocks.lstat.mockReset();
    mocks.retired.mockReset().mockResolvedValue(new Set());
    mocks.writeFile.mockReset();
    mocks.resolveMediaDownloadRequest.mockReset().mockImplementation(async (url: string) => ({ url }));
    mocks.requiresImageContainerValidation.mockReset().mockImplementation((access?: { origin: string }) => access?.origin === officialImageAccess.origin);
    mocks.resolveUniqueDestPath.mockImplementation(async (dataDir: string, fileName: string) => (
      `${dataDir}/${fileName}`
    ));
  });

  it('reuses the same shared media file across episodes without allocating or writing a copy', async () => {
    const filePath = '/project/data/Library/角色.png';
    mocks.invoke.mockResolvedValue({ path: filePath, totalBytes: 3, contentType: null });
    const options = { reuseExistingProjectFile: true, redactErrors: true };
    for (const episodeId of ['episode-1', 'episode-2']) {
      await expect(copyFileToProjectData(filePath, episodeId, options)).resolves.toEqual({
        filePath, assetUrl: `asset://${filePath}`, fileName: '角色.png',
      });
    }
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenCalledWith('copy_file_streamed', expect.objectContaining({
      sourcePath: filePath, destinationPath: filePath, reuseRoot: '/project/data',
    }));
    expect(mocks.resolveUniqueDestPath).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.notifyProjectDiskChanged).not.toHaveBeenCalled();
  });

  it.each(['/external/图片.png', '/project/data-other/图片.png', '/project/data/../other/图片.png'])(
    'still copies external or non-project paths instead of treating them as shared: %s', async (sourcePath) => {
      mocks.invoke.mockResolvedValue({ path: '/project/data/图片.png', totalBytes: 3 });
      const result = await copyFileToProjectData(sourcePath, 'episode-2', { reuseExistingProjectFile: true });
      expect(result?.filePath).toBe('/project/data/图片.png');
      expect(mocks.resolveUniqueDestPath).toHaveBeenCalledOnce();
      expect(mocks.invoke.mock.calls[0][1]).not.toHaveProperty('reuseRoot');
      expect(mocks.notifyProjectDiskChanged).toHaveBeenCalledOnce();
    },
  );

  it('does not create a Library copy for an original already in a native project group', async () => {
    const path = '/project/data/第一集/场景.png';
    mocks.invoke.mockResolvedValue({ path, totalBytes: 3 });
    const saved = await copyFileToProjectData(path, 'native-test', {
      reuseExistingProjectFile: true, deduplicateByContent: true, projectSubdirectory: 'Library',
    });
    expect(saved?.filePath).toBe(path);
    expect(saved?.reused).toBe(true);
    expect(mocks.resolveUniqueDestPath).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith('copy_file_streamed',
      expect.objectContaining({ sourcePath: path, destinationPath: path, reuseRoot: '/project/data' }));
  });

  it('reuses an explicitly bound imported subroot and rejects an unbound one', async () => {
    const rootRef = 'r2-11111111-1111-4111-8111-111111111111';
    const root = '/project/data/roots/' + rootRef;
    const source = root + '/imports/episode/clip.mp4';
    const project = { id: 'native-owner', storageRootRef: 'primary', storageBindings: [{ rootRef }] };
    mocks.readNativeProject.mockResolvedValue({ project });
    mocks.invoke.mockImplementation(async (cmd) => cmd === 'resolve_native_project_media_subroot' ? root : { path: source });
    const copy = () => copyFileToProjectData(source, 'native-test', { reuseExistingProjectFile: true });
    await expect(copy()).resolves.toMatchObject({ filePath: source, reused: true });
    expect(mocks.invoke).toHaveBeenCalledWith('copy_file_streamed', expect.objectContaining({ reuseRoot: root }));
    mocks.readNativeProject.mockResolvedValue({ project: { ...project, storageBindings: [] } });
    await expect(copy()).rejects.toThrow();
    expect(mocks.resolveUniqueDestPath).not.toHaveBeenCalled();
  });

  it('同一目录按申请顺序进入跨窗口锁，首项准备慢或失败不会拖住其他目录或丢掉下一项', async () => {
    const { withOriginalRootLock } = await import('../../src/services/fs/managedOriginal');
    const hashes = await import('../../src/services/mediaDataUrl');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const firstName = '1'.repeat(64);
    const digest = vi.spyOn(hashes, 'sha256BytesHex').mockImplementationOnce(async () => {
      await gate;
      return firstName;
    }).mockImplementation(async (key) => new TextDecoder().decode(key).endsWith('/data') ? firstName : '2'.repeat(64));
    const request = vi.fn((_name: string, run: () => Promise<void>) => run());
    vi.stubGlobal('navigator', { locks: { request } });
    const order: string[] = [];
    const failure = new Error('first failed');
    const finished = Promise.allSettled([
      withOriginalRootLock('/project/data/', async () => { order.push('first'); throw failure; }),
      withOriginalRootLock('/project/data', async () => { order.push('second'); }),
    ]);
    try {
      await withOriginalRootLock('/another/root', async () => { order.push('independent'); });
      expect(order).toEqual(['independent']);
    } finally { release(); await finished; digest.mockRestore(); }
    expect(await finished).toEqual([{ status: 'rejected', reason: failure }, { status: 'fulfilled', value: undefined }]);
    expect(order).toEqual(['independent', 'first', 'second']);
    expect(request.mock.calls.map(([key]) => key)).toEqual(['2'.repeat(64), firstName, firstName].map((key) => 'ai-canvas-original-' + key));
  });

  it('serializes same-byte imports under different names with one verified publication', async () => {
    const nonce = process.env.ORIGINAL_PROBE || crypto.randomUUID();
    const first = nonce + '.mp4';
    const digest = 'd'.repeat(64);
    let file: string | null = null;
    const published: string[] = [];
    mocks.invoke.mockImplementation(async (_cmd, args) => {
      if (typeof args.sourcePath === 'object') return { relative: file, bytes: 9, sha256: digest };
      published.push(args.destinationPath);
      file = args.destinationPath.split('/').pop();
      return { path: args.destinationPath, totalBytes: 9 };
    });
    const results = await Promise.all([first, '另一个名字.mp4'].map(name => copyFileToProjectData('/external/' + name,
      'native-test', { reuseExistingProjectFile: true, deduplicateByContent: true })));
    expect(published).toEqual(['/project/data/' + first]);
    expect(mocks.invoke).toHaveBeenCalledWith('copy_file_streamed',
      expect.objectContaining({ expectedContent: { bytes: 9, sha256: digest } }));
    expect(results[1]?.filePath).toBe(results[0]?.filePath);
    expect(results[1]?.reused).toBe(true);
    if (process.env.ORIGINAL_PROBE) console.log('imported once', results[1]?.fileName);
  });

  it('rejects an unsafe lookup result instead of adopting it or silently writing a second file', async () => {
    mocks.invoke.mockResolvedValue({ relative: '../escape.png', bytes: 3, sha256: 'a'.repeat(64) });
    await expect(copyFileToProjectData('/external/a.png', 'native-test', { deduplicateByContent: true }))
      .rejects.toThrow('无法核验');
    expect(mocks.resolveUniqueDestPath).not.toHaveBeenCalled();
  });

  it('reuses renamed originals for inline and binary imports without writing them twice', async () => {
    mocks.invoke.mockImplementation(async (_cmd, args) => ({ ...args.sourcePath.lookup, relative: 'Library/原始.png' }));
    const saved = await Promise.all([
      saveDataUrlToProjectData('data:image/png;base64,AQID', 'native-test', 'copy.png', { deduplicateByContent: true }),
      saveBinaryToProjectData(Uint8Array.of(1, 2, 3), 'native-test', 'paste.png', { deduplicateByContent: true }),
    ]);
    expect(saved.map(row => row?.filePath)).toEqual(['/project/data/Library/原始.png', '/project/data/Library/原始.png']);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('keeps ordinary node copies independent even when their source is in the project', async () => {
    mocks.resolveUniqueDestPath.mockResolvedValueOnce('/project/data/图片_1.png');
    mocks.invoke.mockResolvedValue({ path: '/project/data/图片_1.png', totalBytes: 3 });
    expect((await copyFileToProjectData('/project/data/图片.png', 'episode-1'))?.filePath)
      .toBe('/project/data/图片_1.png');
    expect(mocks.invoke.mock.calls[0][1]).not.toHaveProperty('reuseRoot');
  });

  it('fails closed when native validation rejects reuse instead of silently copying or disclosing paths', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('unapproved /private/path'));
    await expect(copyFileToProjectData('/project/data/图片.png', 'episode-1', {
      reuseExistingProjectFile: true, redactErrors: true,
    })).resolves.toBeNull();
    expect(mocks.invoke).toHaveBeenCalledOnce();
    expect(mocks.resolveUniqueDestPath).not.toHaveBeenCalled();
    expect(mocks.notifyProjectDiskChanged).not.toHaveBeenCalled();
  });

  it('does not reuse a path retired by a project media relocation', async () => {
    const filePath = '/project/data/图片.png';
    mocks.retired.mockResolvedValueOnce(new Set([filePath]));
    await expect(copyFileToProjectData(filePath, 'episode-1', {
      reuseExistingProjectFile: true, redactErrors: true,
    })).resolves.toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.resolveUniqueDestPath).not.toHaveBeenCalled();
  });

  it('serializes same-name downloads until the first destination exists', async () => {
    const existingPaths = new Set<string>();
    mocks.resolveUniqueDestPath.mockImplementation(async (dataDir: string, fileName: string) => {
      const dotIndex = fileName.lastIndexOf('.');
      const baseName = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
      const extension = dotIndex > 0 ? fileName.slice(dotIndex) : '';
      let candidate = `${dataDir}/${fileName}`;
      let counter = 1;
      while (existingPaths.has(candidate)) {
        candidate = `${dataDir}/${baseName}_${counter}${extension}`;
        counter += 1;
      }
      return candidate;
    });

    let releaseFirstDownload: () => void = () => undefined;
    const firstDownloadGate = new Promise<void>((resolve) => {
      releaseFirstDownload = resolve;
    });
    let downloadCount = 0;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command !== 'download_file_streamed') return undefined;
      downloadCount += 1;
      if (downloadCount === 1) await firstDownloadGate;
      existingPaths.add(args.destinationPath);
      return { path: args.destinationPath, totalBytes: 1, contentType: 'image/png' };
    });

    const first = downloadUrlAndSave(
      'https://example.com/first.png',
      'project-1',
      'ai-image',
      'AI 图片',
    );
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));

    const second = downloadUrlAndSave(
      'https://example.com/second.png',
      'project-1',
      'ai-image',
      'AI 图片',
    );
    await vi.waitFor(() => expect(mocks.ensureProjectDataDir).toHaveBeenCalledTimes(2));

    expect(mocks.resolveUniqueDestPath).toHaveBeenCalledTimes(1);
    releaseFirstDownload();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { filePath: '/project/data/AI 图片.png', assetUrl: 'asset:///project/data/AI 图片.png' },
      { filePath: '/project/data/AI 图片_1.png', assetUrl: 'asset:///project/data/AI 图片_1.png' },
    ]);
    expect(mocks.resolveUniqueDestPath).toHaveBeenCalledTimes(2);
  });

  it.each<[string, string, Uint8Array]>([
    ['image/gif', 'gif', new Uint8Array([71, 73, 70, 56, 57, 97, 64, 1, 200, 0, 128, 0, 0, 0, 0, 0, 255, 255, 255, 33, 249, 4, 1, 0, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0, 59])],
    ['image/svg+xml', 'svg', new TextEncoder().encode('<?xml version="1.0"?>\n<!-- original -->\n<svg width="320" height="200"><path d="M0 0h1"/></svg>')],
  ])('saves extensionless controlled image URLs with the detected %s format and unchanged bytes', async (mime, extension, bytes) => {
    const files = mockMediaDisk({ [`/project/data/原件.${extension}`]: new Uint8Array([9]) });
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === 'download_file_streamed') {
        expect(args.expectedMediaKind).toBe('image');
        files.set(args.destinationPath, bytes);
        return { path: args.destinationPath, totalBytes: bytes.length, contentType: mime };
      }
      if (command === 'copy_file_streamed') {
        if (files.has(args.destinationPath)) throw new Error('destination exists');
        files.set(args.destinationPath, files.get(args.sourcePath)!);
        return { path: args.destinationPath, totalBytes: bytes.length, contentType: null };
      }
      throw new Error(`unexpected command ${command}`);
    });
    const result = await persistMediaUrlToProjectData('https://api.relayonapi.com/v1/files/result/content', 'project', 'ai-image', '原件', {
      mediaDownloadAccess: officialImageAccess, throwOnError: true,
    });
    expect(result).toMatchObject({ filePath: `/project/data/原件_1.${extension}`, assetUrl: `asset:///project/data/原件_1.${extension}`, width: 320, height: 200 });
    expect(files.get(result.filePath!)).toEqual(bytes);
    expect(files.get(`/project/data/原件.${extension}`)).toEqual(new Uint8Array([9]));
    expect(files.has('/project/data/原件.png')).toBe(false);
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith('/project/data/原件.png');
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('keeps the downloaded original when exclusive publication with the detected suffix fails', async () => {
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === 'download_file_streamed') return { path: args.destinationPath, totalBytes: 40, contentType: 'image/svg+xml' };
      throw new Error('目标文件已存在，已拒绝覆盖');
    });
    await expect(downloadUrlAndSave('https://api.relayonapi.com/content/opaque', 'project', 'ai-image', '原件', {
      mediaDownloadAccess: officialImageAccess, throwOnError: true,
    }))
      .rejects.toThrow('目标文件已存在，已拒绝覆盖');
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('keeps the verified original if cancelled before publishing its detected suffix', async () => {
    const controller = new AbortController();
    const files = mockMediaDisk();
    const bytes = new TextEncoder().encode('<svg width="1" height="1"/>');
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === 'cancel_file_transfer') return undefined;
      files.set(args.destinationPath, bytes);
      controller.abort();
      return { path: args.destinationPath, totalBytes: bytes.length, contentType: 'image/svg+xml' };
    });
    await expect(downloadUrlAndSave('https://api.relayonapi.com/content/opaque', 'project', 'ai-image', '原件', {
      signal: controller.signal, throwOnError: true,
      mediaDownloadAccess: officialImageAccess,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(files.get('/project/data/原件.png')).toEqual(bytes);
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'copy_file_streamed')).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each([
    ['apimart', new URL(APIMART_BASE_URL).origin],
    ['ccc-photo-fixture', new URL(CCCAPI_BASE_URL).origin],
  ])('rejects a non-image response for a named generated image on %s', async (providerConfigId, origin) => {
    const existingPath = '/project/data/原件.png';
    const files = mockMediaDisk({ [existingPath]: new Uint8Array([7]) });
    const access = { providerConfigId, origin, auth: { type: 'bearer' as const } };
    const url = 'https://synthetic-cdn.example/result';
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      expect(command).toBe('download_file_streamed');
      expect(args).toMatchObject({ url, expectedMediaKind: 'image' });
      // Native verifier rejects the HTTP 200 error page before publishing.
      throw new Error('下载结果不是受支持的图片或超出尺寸限制');
    });
    await expect(downloadUrlAndSave(url, 'project', 'ai-image', '原件', {
      mediaDownloadAccess: access, namedRootImage: true, throwOnError: true,
    })).rejects.toThrow('下载结果不是受支持的图片');
    expect([...files]).toEqual([[existingPath, new Uint8Array([7])]]);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.notifyProjectDiskChanged).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps AVIF downloads on the existing path without new image validation (named root: %s)', async (namedRootImage) => {
    const url = 'https://provider.example/result.avif', access = { providerConfigId: 'other-image', origin: 'https://provider.example' };
    mocks.invoke.mockResolvedValue({ path: '/project/data/原件.avif', totalBytes: 20, contentType: 'image/avif' });
    await expect(downloadUrlAndSave(url, 'project', 'ai-image', '原件', { mediaDownloadAccess: access, namedRootImage }))
      .resolves.toEqual({ filePath: '/project/data/原件.avif', assetUrl: 'asset:///project/data/原件.avif' });
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('download_file_streamed', expect.not.objectContaining({ expectedMediaKind: expect.anything() }));
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each(['webp', 'avif'])('keeps only a named root image with the MIME extension (%s)', async (extension) => {
    const bytes = new Uint8Array([1, 2, 3]);
    const files = mockMediaDisk();
    const url = 'https://provider.example/result';
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === 'download_file_streamed') {
        expect(args.expectedMediaKind).toBeUndefined();
        files.set(args.destinationPath, bytes);
        return { path: args.destinationPath, totalBytes: bytes.length, contentType: `image/${extension}` };
      }
      if (command === 'copy_file_streamed') {
        expect(args.sourcePath).toBe('/project/data/傻狍子.png');
        files.set(args.destinationPath, files.get(args.sourcePath)!);
        return { path: args.destinationPath, totalBytes: bytes.length, contentType: null };
      }
      throw new Error(`unexpected command ${command}`);
    });
    const media = await downloadUrlAndSave(url, 'project', 'ai-image', '傻狍子', { namedRootImage: true, throwOnError: true });
    expect(media?.filePath).toBe(`/project/data/傻狍子.${extension}`);
    expect([...files]).toEqual([[`/project/data/傻狍子.${extension}`, bytes]]);
  });

  it('resumes a named candidate after publication but before receipt, without adopting a replacement', async () => {
    const files = mockMediaDisk();
    const nonce = process.env.ORIGINAL_PROBE || crypto.randomUUID();
    const label = '中断-' + nonce;
    const dest = '/project/data/' + label + '.webp';
    const bytes = new TextEncoder().encode(nonce);
    const digest = 'd'.repeat(64);
    let downloads = 0;
    let interrupt = true;
    let replaceOnPublish = false;
    mocks.lstat.mockImplementation(async (path: string) => {
      if (/\/native-generation-[^/]+$/.test(path)) return { isDirectory: true };
      if (!files.has(path)) throw new Error('missing');
      return { isFile: true, size: files.get(path)!.length };
    });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'inspect_project_archive_assets') {
        const path = args.selectedPaths[0];
        const data = files.get(args.assetsDir + '/' + path);
        return data ? [{ path, bytes: data.length, sha256: data === bytes ? digest : 'f'.repeat(64) }] : [];
      }
      if (command === 'download_file_streamed') downloads++;
      else if (command !== 'copy_file_streamed') throw new Error('unexpected command ' + command);
      if (files.has(args.destinationPath)) throw new Error('exclusive');
      files.set(args.destinationPath, command === 'download_file_streamed' ? bytes : files.get(args.sourcePath)!);
      if (replaceOnPublish && args.destinationPath.startsWith('/project/data/')) {
        files.set(args.destinationPath, new Uint8Array(bytes.length));
      }
      return { path: args.destinationPath, totalBytes: bytes.length, contentType: 'image/webp' };
    });
    const { persistNativeMediaResult } = await import('../../src/services/ai/nativeMedia/nativeMediaResultPersistence');
    const record = { ownerProjectId: 'owner', operationId: crypto.randomUUID(), resultRootRef: 'fixture-root' };
    const save = (taskId = 'first') => persistNativeMediaResult('https://fixture.example/original.png', 'native-test', {
      category: 'image', label, missingFileMessage: 'missing', namedRootImage: true, candidate: { record, taskId, ordinal: 0 },
      assertCurrent: () => { if (interrupt && files.has(dest)) throw new Error('lease lost'); },
    });
    vi.mocked(verifyGeneratedImage).mockRejectedValueOnce(new Error('图片原件无法解码或实际尺寸无效'));
    await expect(save()).rejects.toThrow();
    expect([...files.keys()]).toEqual([]);
    expect(downloads).toBe(1);
    downloads = 0;
    await expect(save()).rejects.toThrow();
    interrupt = false;
    expect([...files.keys()]).toEqual([dest]);
    await expect(save()).resolves.toMatchObject({ relativePath: label + '.webp', sha256: digest });
    expect(downloads).toBe(1);
    expect([...files.keys()]).toEqual([dest]);
    if (process.env.ORIGINAL_PROBE) console.log('named recovery', new TextDecoder().decode(files.get(dest)));
    files.set(dest, new Uint8Array(bytes.length));
    await expect(save()).rejects.toThrow();
    expect(downloads).toBe(1);
    expect([...files.keys()]).toEqual([dest]);
    await expect(save('second')).resolves.toMatchObject({ relativePath: label + '_1.webp' });
    expect(downloads).toBe(2);
    replaceOnPublish = true;
    await expect(save('third')).rejects.toThrow('未绑定到原任务');
    expect(downloads).toBe(3);
  });

  it('preserves the local source image extension when saving under the node name', async () => {
    const path = '/project/data/傻狍子.webp';
    mocks.invoke.mockResolvedValue({ path, totalBytes: 24, contentType: null });
    await expect(downloadUrlAndSave('file:///source/result.webp', 'project', 'ai-image', '傻狍子', { namedRootImage: true }))
      .resolves.toMatchObject({ filePath: path });
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('copy_file_streamed', expect.objectContaining({
      sourcePath: '/source/result.webp', destinationPath: path,
    }));
  });

  it('requires native video validation when downloading a Windows ComfyUI result to a Mac project', async () => {
    const url = 'http://comfy.test:8188/view?filename=final.mp4&subfolder=video&type=output';
    mocks.invoke.mockResolvedValue({ path: '/project/data/镜3.mp4', totalBytes: 1024, contentType: 'video/mp4' });
    await expect(persistMediaUrlToProjectData(url, 'project-1', 'ai-video', '镜3'))
      .resolves.toMatchObject({ filePath: '/project/data/镜3.mp4', mediaUrl: 'asset:///project/data/镜3.mp4', sourceUrl: url });
    expect(mocks.invoke).toHaveBeenCalledWith('download_file_streamed', expect.objectContaining({
      url, destinationPath: '/project/data/镜3.mp4', expectedMediaKind: 'video',
    }));
  });

  it('resolves current connection access only at download time and streams it to the native downloader', async () => {
    const url = 'https://provider.example/v1/videos/task/content';
    const access = { providerConfigId: 'provider-video', origin: 'https://provider.example', auth: { type: 'bearer' as const } };
    const downloadAccess = { origin: access.origin, headers: { Authorization: 'Bearer current-fixture' } };
    mocks.resolveMediaDownloadRequest.mockResolvedValue({ url, downloadAccess });
    mocks.invoke.mockResolvedValue({ path: '/project/data/视频.mp4', totalBytes: 1024, contentType: 'video/mp4' });
    await expect(persistMediaUrlToProjectData(url, 'project-1', 'ai-video', '视频', { mediaDownloadAccess: access }))
      .resolves.toMatchObject({ mediaUrl: 'asset:///project/data/视频.mp4', sourceUrl: url });
    expect(mocks.resolveMediaDownloadRequest).toHaveBeenCalledExactlyOnceWith(url, access);
    expect(mocks.invoke).toHaveBeenCalledWith('download_file_streamed', expect.objectContaining({
      url, downloadAccess, expectedMediaKind: 'video',
    }));
    expect(JSON.stringify(access)).not.toContain('current-fixture');
  });

  it.each([
    ['relayon-fixture', 'https://api.relayonapi.com'],
    ['ccc-video-fixture', 'https://cccapi.cn'],
  ])('streams protected video over 64 MiB and keeps a local source for %s', async (providerConfigId, origin) => {
    const access = { providerConfigId, origin, auth: { type: 'bearer' as const } };
    const url = `${access.origin}/v1/videos/original-task/content`;
    const downloadAccess = { origin: access.origin, headers: { Authorization: 'Bearer native-fixture-only' } };
    const filePath = '/project/data/成片.mp4';
    mocks.resolveMediaDownloadRequest.mockResolvedValue({ url, downloadAccess });
    mocks.invoke.mockResolvedValue({ path: filePath, totalBytes: 64 * 1024 * 1024 + 1, contentType: 'video/mp4' });
    await expect(persistMediaUrlToProjectData(url, 'project-1', 'ai-video', '成片', {
      mediaDownloadAccess: access, namedRootVideo: true,
    })).resolves.toMatchObject({ filePath, mediaUrl: `asset://${filePath}`, sourceUrl: `asset://${filePath}` });
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('download_file_streamed', expect.objectContaining({
      url, downloadAccess, destinationPath: filePath, expectedMediaKind: 'video',
    }));
  });

  it('retains public CDN downloads without adding access headers and never resolves access for local copies', async () => {
    const url = 'https://cdn.example/result.png';
    const access = { providerConfigId: 'provider-image', origin: 'https://provider.example' };
    mocks.invoke.mockResolvedValue({ path: '/project/data/图片.png', totalBytes: 1, contentType: 'image/png' });
    await downloadUrlAndSave(url, 'project-1', 'ai-image', '图片', { mediaDownloadAccess: access });
    expect(mocks.invoke).toHaveBeenCalledWith('download_file_streamed', expect.not.objectContaining({ downloadAccess: expect.anything() }));
    mocks.resolveMediaDownloadRequest.mockClear();
    await downloadUrlAndSave('file:///source/local.png', 'project-1', 'ai-image', '本地', { mediaDownloadAccess: access });
    expect(mocks.resolveMediaDownloadRequest).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith('copy_file_streamed', expect.not.objectContaining({ downloadAccess: expect.anything() }));
  });

  it('does not start a native download if the original connection can no longer provide access', async () => {
    mocks.resolveMediaDownloadRequest.mockRejectedValue(new Error('原连接已不存在'));
    await expect(persistMediaUrlToProjectData('https://provider.example/v1/images/task/content', 'project-1', 'ai-image', '图片', {
      mediaDownloadAccess: { providerConfigId: 'removed', origin: 'https://provider.example' },
    })).rejects.toBeInstanceOf(MediaPersistenceError);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('writes base64 image results directly into the project directory', async () => {
    const result = await downloadUrlAndSave(
      'data:image/png;base64,AQID',
      'project-1',
      'ai-image',
      '自定义接口图片',
    );

    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.writeFile).toHaveBeenCalledWith(
      '/project/data/自定义接口图片.png',
      new Uint8Array([1, 2, 3]),
      { createNew: true },
    );
    expect(result).toEqual({
      filePath: '/project/data/自定义接口图片.png',
      assetUrl: 'asset:///project/data/自定义接口图片.png',
    });
  });

  it('reuses the same ordinary filename during persistence retries', async () => {
    mockMediaDisk();

    const first = await saveDataUrlToProjectData(
      'data:image/png;base64,AQID',
      'project-1',
      '历史图片.png',
      { deduplicateByContent: true },
    );
    const second = await saveDataUrlToProjectData(
      'data:image/png;base64,AQID',
      'project-1',
      '历史图片.png',
      { deduplicateByContent: true },
    );

    expect(first).toEqual(second);
    expect(first?.filePath).toBe('/project/data/历史图片.png');
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
    expect(mocks.notifyProjectDiskChanged).toHaveBeenCalledTimes(1);
  });

  it('numbers different content without overwriting a same-named file', async () => {
    const original = new Uint8Array([9, 9, 9]);
    const files = mockMediaDisk({ '/project/data/历史图片.png': original });
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png', { deduplicateByContent: true });
    expect(result?.filePath).toBe('/project/data/历史图片_1.png');
    expect(files.get('/project/data/历史图片.png')).toBe(original);
    expect(files.get('/project/data/历史图片_1.png')).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('reuses a matching numbered file after a missing intermediate suffix', async () => {
    mockMediaDisk({
      '/project/data/历史图片.png': new Uint8Array([9, 9, 9]),
      '/project/data/历史图片_2.png': new Uint8Array([1, 2, 3]),
    });
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png', { deduplicateByContent: true });
    expect(result?.filePath).toBe('/project/data/历史图片_2.png');
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('creates only one file for concurrent retries of the same content', async () => {
    mockMediaDisk();
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png', { deduplicateByContent: true })));
    expect(results.every((result) => result?.filePath === '/project/data/历史图片.png')).toBe(true);
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
  });

  it('serializes case-variant macOS retries and reuses the original disk spelling', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    mocks.ensureProjectDataDir.mockResolvedValue('/Users/p');
    const files = mockMediaDisk();
    const results = await Promise.all(['Result.png', 'result.PNG', 'RESULT.png'].map((name) =>
      saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', name, { deduplicateByContent: true })));
    expect(results.map((result) => result?.filePath)).toEqual(Array(3).fill('/Users/p/Result.png'));
    expect(files.size).toBe(1);
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
  });

  it('reuses an existing macOS normalization variant without creating another file', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    mocks.ensureProjectDataDir.mockResolvedValue('/Users/p');
    mockMediaDisk({ '/Users/p/Cafe\u0301.png': new Uint8Array([1, 2, 3]) });
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', 'Café.png', { deduplicateByContent: true });
    expect(result?.filePath).toBe('/Users/p/Cafe\u0301.png');
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('keeps differently cased Linux filenames separate even for equal contents', async () => {
    vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
    mocks.ensureProjectDataDir.mockResolvedValue('/home/p');
    const files = mockMediaDisk({ '/home/p/Result.png': new Uint8Array([1, 2, 3]) });
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', 'result.png', { deduplicateByContent: true });
    expect(result?.filePath).toBe('/home/p/result.png');
    expect(files.size).toBe(2);
  });

  it('does not reuse a retired source even when its contents still match', async () => {
    mockMediaDisk({ '/project/data/历史图片.png': new Uint8Array([1, 2, 3]) });
    mocks.retired.mockResolvedValue(new Set(['/project/data/历史图片.png']));
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png', { deduplicateByContent: true });
    expect(result?.filePath).toBe('/project/data/历史图片_1.png');
  });

  it.each(['stat', 'read'])('keeps saving when a deduplication candidate disappears during %s', async (stage) => {
    const path = '/project/data/历史图片.png';
    const files = mockMediaDisk({ [path]: new Uint8Array([1, 2, 3]) });
    const disappear = async () => {
      files.delete(path);
      throw new Error('No such file or directory (os error 2)');
    };
    if (stage === 'stat') mocks.lstat.mockImplementationOnce(disappear);
    else mocks.readFile.mockImplementationOnce(disappear);
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png',
      { deduplicateByContent: true, throwOnError: true });
    expect(result?.filePath).toBe(path);
    expect(files.get(path)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('does not conceal permission errors while reading a deduplication candidate', async () => {
    mockMediaDisk({ '/project/data/历史图片.png': new Uint8Array([1, 2, 3]) });
    mocks.readFile.mockRejectedValueOnce(new Error('Access is denied. (os error 5)'));
    await expect(saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png',
      { deduplicateByContent: true, throwOnError: true })).rejects.toThrow('Access is denied');
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('rechecks retirement before reusing a candidate moved during hashing', async () => {
    const path = '/project/data/历史图片.png';
    mockMediaDisk({ [path]: new Uint8Array([1, 2, 3]) });
    mocks.retired.mockResolvedValue(new Set([path])).mockResolvedValueOnce(new Set());
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png',
      { deduplicateByContent: true });
    expect(result?.filePath).toBe('/project/data/历史图片_1.png');
  });

  it('honors cancellation during the last retirement check before content reuse', async () => {
    mockMediaDisk({ '/project/data/图片.png': new Uint8Array([1, 2, 3]) });
    const controller = new AbortController();
    mocks.retired.mockResolvedValueOnce(new Set()).mockImplementationOnce(async () => {
      controller.abort();
      return new Set();
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'image/png' },
    }));
    await expect(downloadUrlAndSave('blob:http://localhost/result', 'project-1', 'image', '图片',
      { deduplicateByContent: true, signal: controller.signal, throwOnError: true })).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.writeFile).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it('returns the numbered disk filename when copying a same-named file', async () => {
    mocks.resolveUniqueDestPath.mockResolvedValueOnce('/project/data/帧动画_1.png');
    mocks.invoke.mockResolvedValueOnce({ path: '/project/data/帧动画_1.png', totalBytes: 3 });
    await expect(copyFileToProjectData('/source/帧动画.png', 'project-1')).resolves.toEqual({
      filePath: '/project/data/帧动画_1.png', assetUrl: 'asset:///project/data/帧动画_1.png', fileName: '帧动画_1.png',
    });
  });

  it('keeps optional copy and binary saves nullable when filename allocation fails', async () => {
    mocks.resolveUniqueDestPath.mockRejectedValue(new Error('journal unavailable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(copyFileToProjectData('/source/图片.png', 'project-1')).resolves.toBeNull();
      await expect(saveBinaryToProjectData(new Uint8Array([1]), 'project-1', '图片.png')).resolves.toBeNull();
      await expect(saveBinaryToProjectData(new Uint8Array([1]), 'project-1', '图片.png',
        { throwOnError: true })).rejects.toThrow('journal unavailable');
      expect(mocks.writeFile).not.toHaveBeenCalled();
      expect(mocks.invoke).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('reuses an existing legacy content-addressed file without renaming it', async () => {
    const { sha256BytesHex } = await import('../../src/services/mediaDataUrl');
    const bytes = new Uint8Array([1, 2, 3]);
    const path = `/project/data/历史图片-${(await sha256BytesHex(bytes)).slice(0, 20)}.png`;
    mockMediaDisk({ [path]: bytes });
    const result = await saveDataUrlToProjectData('data:image/png;base64,AQID', 'project-1', '历史图片.png', { deduplicateByContent: true });
    expect(result?.filePath).toBe(path);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('uses ordinary names for deduplicated blob results too', async () => {
    mockMediaDisk();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'image/png' },
    }));
    const result = await downloadUrlAndSave('blob:http://localhost/result', 'project-1', 'image', '图片', { deduplicateByContent: true });
    expect(result?.filePath).toBe('/project/data/图片.png');
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
    fetchMock.mockRestore();
  });

  it('writes blob video results directly into the project directory', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      new Uint8Array([4, 5, 6]),
      { headers: { 'content-type': 'video/mp4' } },
    ));

    const result = await downloadUrlAndSave(
      'blob:http://localhost/generated-video',
      'project-1',
      'ai-video',
      '自定义接口视频',
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'blob:http://localhost/generated-video',
      { signal: undefined },
    );
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.writeFile).toHaveBeenCalledWith(
      '/project/data/自定义接口视频.mp4',
      new Uint8Array([4, 5, 6]),
      { createNew: true },
    );
    expect(result).toEqual({
      filePath: '/project/data/自定义接口视频.mp4',
      assetUrl: 'asset:///project/data/自定义接口视频.mp4',
    });

    fetchMock.mockRestore();
  });

  it('allocates local processor outputs inside the project directory', async () => {
    await expect(resolveProjectOutputPath('project-1', '主体识别.png'))
      .resolves.toBe('/project/data/主体识别.png');
    expect(mocks.resolveUniqueDestPath).toHaveBeenCalledWith('/project/data', '主体识别.png', true);
  });
});

describe('persistMediaUrlToProjectData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauriEnv.mockReturnValue(true);
    mocks.ensureProjectDataDir.mockResolvedValue('/project/data');
    mocks.exists.mockResolvedValue(false);
    mocks.readDir.mockReset().mockResolvedValue([]);
    mocks.readFile.mockReset();
    mocks.lstat.mockReset();
    mocks.retired.mockReset().mockResolvedValue(new Set());
    mocks.writeFile.mockReset();
    mocks.invoke.mockReset();
    mocks.resolveUniqueDestPath.mockImplementation(async (dataDir: string, fileName: string) => (
      `${dataDir}/${fileName}`
    ));
  });

  it.each([
    ['runninghub', '媒体下载等待超时，请继续取回原结果'],
    ['custom-relay', '读取传输数据失败: 媒体下载连接失败，请检查网络后继续取回原结果'],
    ['no-access', '下载请求失败: HTTP 503 Service Unavailable'],
  ])('reattempts only the original video transfer once, under the same destination lock (%s)', async (providerConfigId, error) => {
    const nonce = process.env.ORIGINAL_PROBE || crypto.randomUUID();
    const mediaDownloadAccess = providerConfigId === 'no-access' ? undefined : { providerConfigId, origin: 'https://video.test' };
    const url = 'https://video.test/result.mp4';
    const downloadAccess = mediaDownloadAccess && { origin: mediaDownloadAccess.origin, headers: { Authorization: 'Bearer fixture' } };
    const filePath = '/project/data/' + nonce + '.mp4';
    mocks.resolveMediaDownloadRequest.mockResolvedValue({ url, downloadAccess });
    mocks.invoke.mockRejectedValueOnce(error).mockResolvedValueOnce({ path: filePath, totalBytes: 10, contentType: 'video/mp4' });
    const saved = await persistMediaUrlToProjectData(url, 'project-1', 'ai-video', nonce,
      mediaDownloadAccess ? { mediaDownloadAccess } : { retryVideoDownload: true });
    expect(saved.filePath).toBe(filePath);
    expect(mocks.resolveUniqueDestPath).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    for (const [command, args] of mocks.invoke.mock.calls) {
      expect(command).toBe('download_file_streamed');
      expect(args).toMatchObject({ url, destinationPath: filePath, expectedMediaKind: 'video' });
      expect(args.downloadAccess).toEqual(downloadAccess);
    }
    expect(mocks.invoke.mock.calls[0][1].taskId).not.toBe(mocks.invoke.mock.calls[1][1].taskId);
    if (process.env.ORIGINAL_PROBE) console.log('VIDEO_RETRY', providerConfigId, saved.filePath?.split('/').pop(), mocks.invoke.mock.calls.length);
  });

  it.each(['temporary', 'alternate', 'aborted', 'stale', 'connection', 'changed-alternate', 'ambiguous', 'published', 'permission', 'disk', 'auth', 'proxy'])(
    'caps video attempts even with an alternate and stops on unsafe failures (%s)', async (outcome) => {
      const { withVideoDownloadAlternates } = await import('../../src/services/ai/modelProtocolPoll');
      const access = { providerConfigId: 'toapis-fixture', origin: 'https://toapis.com', auth: { type: 'bearer' as const } };
      const url = access.origin + '/generated/video.mp4';
      const alternate = 'https://files.toapis.com/signed.mp4';
      const mediaDownloadAccess = ['alternate', 'changed-alternate', 'published', 'ambiguous', 'permission', 'disk', 'auth', 'proxy'].includes(outcome)
        ? withVideoDownloadAlternates(access, [{ primary: url, alternate }]) : access;
      const request = { url, downloadAccess: { origin: access.origin, headers: { Authorization: 'Bearer fixture' } } };
      mocks.resolveMediaDownloadRequest.mockResolvedValue(request);
      if (outcome === 'connection' || outcome === 'changed-alternate') mocks.resolveMediaDownloadRequest.mockResolvedValueOnce(request)
        .mockResolvedValueOnce({ url, downloadAccess: { ...request.downloadAccess, headers: { Authorization: 'Bearer changed' } } });
      const controller = new AbortController();
      let started = false;
      mocks.invoke.mockImplementation(async (_command, args) => {
        started = true;
        if (outcome === 'published') return { path: args.destinationPath, totalBytes: 12, contentType: 'video/mp4' };
        if (outcome === 'aborted') controller.abort();
        if (outcome === 'ambiguous') throw new Error('IPC timeout');
        if (outcome === 'permission') throw new Error('permission denied');
        if (outcome === 'disk') throw new Error('写入目标文件失败: timeout');
        if (outcome === 'auth') throw new Error('下载请求失败: HTTP 403 Forbidden');
        if (outcome === 'proxy') throw new Error('下载请求失败: HTTP 407 Proxy Authentication Required');
        throw new Error('下载请求失败: HTTP 502 Bad Gateway');
      });
      await expect(persistMediaUrlToProjectData(url, 'project', 'ai-video', '成片', {
        mediaDownloadAccess, signal: controller.signal, assertCurrent() {
          if (started && outcome === 'published') {
            started = false;
            throw new Error('媒体下载连接失败');
          }
          if (started && outcome === 'stale') throw new Error('原媒体租约已变化');
        },
      })).rejects.toBeDefined();
      const downloads = mocks.invoke.mock.calls.filter(([command]) => command === 'download_file_streamed');
      expect(downloads.map(([, args]) => args.url)).toEqual(outcome === 'alternate' ? [url, alternate] : outcome === 'temporary' ? [url, url] : [url]);
      if (outcome === 'alternate') expect(downloads[1][1]).not.toHaveProperty('downloadAccess');
    });

  it.each(['first', 'download', 'alternate', 'directory'])('retains a synchronous response but stops cancelled retry work (%s)', async (mode) => {
    const { withVideoDownloadAlternates } = await import('../../src/services/ai/modelProtocolPoll');
    const url = 'https://toapis.com/generated/first.mp4';
    const access = { providerConfigId: 'toapis-fixture', origin: 'https://toapis.com' };
    const mediaDownloadAccess = mode === 'alternate'
      ? withVideoDownloadAlternates(access, [{ primary: url, alternate: 'https://cdn.test/file.mp4' }]) : access;
    mocks.resolveMediaDownloadRequest.mockResolvedValue({ url });
    const controller = new AbortController();
    controller.abort();
    if (mode === 'directory') mocks.ensureProjectDataDir.mockRejectedValueOnce(new Error('存储探测繁忙'));
    if (mode === 'first') mocks.invoke.mockResolvedValue({ path: '/project/data/同步.mp4', totalBytes: 10, contentType: 'video/mp4' });
    else mocks.invoke.mockRejectedValue(new Error('媒体下载连接失败'));
    const result = persistMediaUrlToProjectData(url, 'project', 'ai-video', '同步',
      { mediaDownloadAccess, retryVideoDownload: { signal: controller.signal } });
    if (mode === 'first') await expect(result).resolves.toMatchObject({ filePath: '/project/data/同步.mp4' });
    else await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.ensureProjectDataDir).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenCalledTimes(mode === 'directory' ? 0 : 1);
  });

  it.each(['ai-video', 'video-source', 'ai-image', 'ai-audio'])('leaves unbound %s downloads single-shot', async (prefix) => {
    mocks.invoke.mockRejectedValue(new Error('媒体下载连接失败'));
    await expect(persistMediaUrlToProjectData('https://source.test/file', 'project-1', prefix, '原始素材')).rejects.toBeDefined();
    expect(mocks.invoke).toHaveBeenCalledOnce();
  });

  it.each(['存储探测繁忙，请稍后重试', '存储目录响应超时，请检查连接或挂载状态'])(
    'only repeats the video directory lookup on transient storage probes (%s)', async (failure) => {
      mocks.ensureProjectDataDir.mockRejectedValueOnce(new Error(failure));
      mocks.invoke.mockResolvedValue({ path: '/project/data/成片.mp4', totalBytes: 12, contentType: 'video/mp4' });
      await expect(persistMediaUrlToProjectData('https://video.test/result.mp4', 'project', 'ai-video', '成片', { retryVideoDownload: true }))
        .resolves.toMatchObject({ filePath: '/project/data/成片.mp4' });
      expect(mocks.ensureProjectDataDir).toHaveBeenCalledTimes(2);
      expect(mocks.invoke).toHaveBeenCalledOnce();
    });

  it.each(['HTTP 404', '媒体下载连接失败', '下载结果不是有效视频', '磁盘空间不足', 'cancel'] as const)(
    'keeps RelayOn credentials on the original task and only uses its signed CDN after remote failure (%s)', async (failure) => {
      const { pollResolvedModelProtocol, withVideoDownloadAlternates } = await import('../../src/services/ai/modelProtocolPoll');
      const access = { providerConfigId: 'relay-video', origin: 'https://api.relayonapi.com', auth: { type: 'bearer' as const } };
      const base = access.origin + '/v1';
      const id = 'task_123';
      const query = base + '/videos/' + id;
      const primary = query + '/content';
      const alternate = 'https://cdn.example/movie.mp4?signature=keep%2Fthis%2Bvalue&expires=123';
      const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ id, status: 'completed', video_url: alternate }));
      vi.stubGlobal('fetch', fetcher);
      const polled = await pollResolvedModelProtocol({
        method: 'GET', url: query, auth: access.auth, intervalMs: 1, maxAttempts: 1,
        statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], errorPath: 'error.message',
        resultMimeType: 'video/mp4', resultDownload: { url: primary }, resultUrlFallbackPaths: ['url', 'video_url', 'content.video_url'],
      }, 'relay-fixture', undefined, base, undefined, undefined, id, 'relayonapi');
      expect(polled.urls).toEqual([primary]);
      const authorized = withVideoDownloadAlternates(access, polled.videoDownloadAlternates);
      expect(JSON.stringify(authorized)).toBe(JSON.stringify(access));
      const downloadAccess = { origin: access.origin, headers: { Authorization: 'Bearer relay-fixture' } };
      mocks.resolveMediaDownloadRequest.mockResolvedValue({ url: primary, downloadAccess });
      const controller = new AbortController();
      const filePath = '/project/data/万象.mp4';
      mocks.invoke.mockImplementationOnce(async () => {
        if (failure === 'cancel') controller.abort();
        throw new Error(failure === 'cancel' ? 'HTTP 404' : failure);
      }).mockResolvedValue({ path: filePath, totalBytes: 1024, contentType: 'video/mp4' });
      const persisted = persistMediaUrlToProjectData(polled.urls![0], 'project-1', 'ai-video', '万象',
        { mediaDownloadAccess: authorized, namedRootVideo: true, signal: controller.signal });
      const useCdn = failure === 'HTTP 404' || failure === '媒体下载连接失败' || failure === '下载结果不是有效视频';
      if (useCdn) {
        const saved = await persisted;
        expect(saved).toMatchObject({ filePath, mediaUrl: `asset://${filePath}`, sourceUrl: `asset://${filePath}` });
        expect(JSON.stringify(saved)).not.toMatch(/signature|relay-fixture/);
      } else await expect(persisted).rejects.toBeDefined();

      expect(fetcher).toHaveBeenCalledExactlyOnceWith(query, expect.objectContaining({ method: 'GET', headers: downloadAccess.headers }));
      // 再取同任务直链前也要确认原连接不变，外部 CDN 不参与原连接的凭据解析。
      expect(mocks.resolveMediaDownloadRequest.mock.calls).toEqual(useCdn
        ? [[primary, authorized], [primary, authorized]] : [[primary, authorized]]);
      const downloads = mocks.invoke.mock.calls.filter(([command]) => command === 'download_file_streamed').map(([, args]) => args);
      expect(downloads.map(({ url }) => url)).toEqual(useCdn ? [primary, alternate] : [primary]);
      expect(downloads[0]).toMatchObject({ downloadAccess, destinationPath: filePath, expectedMediaKind: 'video' });
      if (useCdn) {
        expect(downloads[1]).toMatchObject({ destinationPath: filePath, expectedMediaKind: 'video' });
        expect(downloads[1]).not.toHaveProperty('downloadAccess');
      }
    },
  );

  it.each(['ok', 'HTTP 404', '磁盘空间不足', 'cancel', 'stale'] as const)(
    'uses ToAPIs same-item alternate only after a real remote failure (%s)', async (outcome) => {
      const { withVideoDownloadAlternates } = await import('../../src/services/ai/modelProtocolPoll');
      const url = 'https://toapis.com/generated/primary.mp4';
      const alternate = 'https://files.toapis.com/alternate.mp4?signature=fixture';
      const access = { providerConfigId: 'toapis-fixture', origin: 'https://toapis.com', auth: { type: 'bearer' as const } };
      const authorized = withVideoDownloadAlternates(access, [{ primary: url, alternate }]);
      const downloadAccess = { origin: access.origin, headers: { Authorization: 'Bearer fixture' } };
      const filePath = '/project/data/成片.mp4';
      const result = { path: filePath, totalBytes: 1024, contentType: 'video/mp4' };
      const controller = new AbortController();
      let stale = false;
      mocks.resolveMediaDownloadRequest.mockResolvedValue({ url, downloadAccess });
      mocks.invoke.mockResolvedValue(undefined);
      if (outcome === 'ok') mocks.invoke.mockResolvedValueOnce(result);
      else if (outcome === 'cancel') mocks.invoke.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('HTTP 404');
      });
      else if (outcome === 'stale') mocks.invoke.mockImplementationOnce(async () => {
        stale = true;
        throw new Error('HTTP 404');
      });
      else mocks.invoke.mockRejectedValueOnce(new Error(outcome)).mockResolvedValueOnce(result);

      const persisted = persistMediaUrlToProjectData(url, 'project-1', 'ai-video', '成片',
        { mediaDownloadAccess: authorized, signal: controller.signal, namedRootVideo: true, assertCurrent: () => {
          if (stale) throw new Error('stale canvas');
        } });
      if (outcome === 'ok') await expect(persisted).resolves.toMatchObject({ sourceUrl: url });
      else if (outcome === 'HTTP 404') await expect(persisted).resolves.toMatchObject({ sourceUrl: `asset://${filePath}` });
      else await expect(persisted).rejects.toBeDefined();

      expect(JSON.stringify(authorized)).toBe(JSON.stringify(access));
      const downloads = mocks.invoke.mock.calls.filter(([command]) => command === 'download_file_streamed');
      expect(downloads[0]?.[1]).toMatchObject({ url, downloadAccess, expectedMediaKind: 'video' });
      expect(downloads).toHaveLength(outcome === 'HTTP 404' ? 2 : 1);
      if (outcome === 'HTTP 404') {
        expect(downloads[1][1]).toMatchObject({ url: alternate, expectedMediaKind: 'video' });
        expect(downloads[1][1]).not.toHaveProperty('downloadAccess');
      }
    },
  );

  it('keeps the source url when there is no project directory to write into', async () => {
    mocks.isTauriEnv.mockReturnValue(false);

    await expect(persistMediaUrlToProjectData(
      'https://cdn.example/generated.png',
      'project-1',
      'ai-image',
      '自定义接口图片',
    )).resolves.toEqual({
      mediaUrl: 'https://cdn.example/generated.png',
      sourceUrl: 'https://cdn.example/generated.png',
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('refuses inline media when there is no project directory to write into', async () => {
    mocks.isTauriEnv.mockReturnValue(false);

    await expect(persistMediaUrlToProjectData(
      'data:image/png;base64,AQID',
      'project-1',
      'ai-image',
      '自定义接口图片',
    )).rejects.toThrow('当前环境没有项目目录');
  });

  it('fails closed instead of returning a temporary media url', async () => {
    mocks.ensureProjectDataDir.mockResolvedValueOnce(null);

    await expect(persistMediaUrlToProjectData(
      'https://cdn.example/generated.png',
      'project-1',
      'ai-image',
      '自定义接口图片',
    )).rejects.toThrow('生成媒体未能写入项目目录');
  });

  it.each([
    ['directory', '自定义存储目录响应超时，请检查连接', '保存目录响应超时，请检查硬盘连接后重试'],
    ['directory', 'forbidden path: C:/private/user/project', '应用拒绝访问项目文件，请在设置中重新选择文件保存目录'],
    ['write', new Error('Access is denied. (os error 5): C:/private/user/image.png'), '系统拒绝写入项目目录，请检查目录的写入权限'],
    ['scan', 'forbidden path: C:/private/user/image.png', '应用拒绝访问项目文件，请在设置中重新选择文件保存目录'],
    ['download', '下载请求失败: HTTP 403 Forbidden https://cdn.example/image?token=private-token', '图片或媒体下载失败（HTTP 403）'],
    ['download', '目标磁盘空间不足，需要至少 999 字节，当前可用 1 字节', '目标磁盘空间不足'],
    ['download', '下载请求失败: connection timed out https://cdn.example/private-token', '下载媒体失败，请检查网络或媒体链接是否已失效'],
    ['download', '视频下载返回空文件', '视频下载返回空文件，可重试下载原任务'],
    ['download', '下载结果不是有效视频', '下载结果不是有效视频，请检查输出格式或下载服务'],
    ['download', '下载返回不完整的分段内容', '下载返回了不完整的视频或媒体，可重试下载原任务'],
    ['write', new Error('unknown private-token C:/private/user/image.png'), '保存过程发生异常，请检查文件保存目录和媒体来源'],
  ])('reports a safe reason for %s failures', async (operation, failure, reason) => {
    const log = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    if (operation === 'directory') mocks.ensureProjectDataDir.mockRejectedValueOnce(failure);
    if (operation === 'write') mocks.writeFile.mockRejectedValueOnce(failure);
    if (operation === 'scan') mocks.readDir.mockRejectedValueOnce(failure);
    if (operation === 'download') mocks.invoke.mockRejectedValueOnce(failure);

    const error = await persistMediaUrlToProjectData(
      operation === 'download' ? 'https://cdn.example/generated.png' : 'data:image/png;base64,AQID',
      'project-1', 'ai-image', '图片', { deduplicateByContent: true },
    ).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(MediaPersistenceError);
    expect((error as Error).message).toBe(`生成媒体未能写入项目目录：${reason}`);
    expect(error).not.toHaveProperty('cause');
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    if (operation === 'directory' || operation === 'scan') expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.ensureProjectDataDir).toHaveBeenCalledWith('project-1', { throwOnError: true });
  });

  it.each([
    { failure: '下载请求失败: HTTP 401 Unauthorized https://private.example/media?key=private-token', kind: 'http', status: 401 },
    { failure: '自定义存储目录响应超时，请检查连接', kind: 'storage_timeout' },
    { failure: new Error('存储目录响应超时，请检查连接或挂载状态'), kind: 'storage_timeout' },
    { failure: '自定义存储目录不可用，请检查挂载状态或访问权限', kind: 'storage_unavailable' },
    { failure: '目录连续无响应，已暂停探测，请在 30 秒后重试', kind: 'storage_paused' },
    { failure: '存储探测繁忙，请稍后重试', kind: 'storage_busy' },
    { failure: '原项目媒体目录不可用', kind: 'storage_unavailable' },
    { failure: '创建临时文件失败（禁止覆盖）: No such file or directory', kind: 'missing_file' },
    { failure: '读取传输数据失败: 媒体下载等待超时，请继续取回原结果', kind: 'timeout' },
    { failure: '写入目标文件失败: operation timed out', kind: 'storage_timeout' },
    { failure: '写入目标文件失败: C:/private/image.png', kind: 'storage_write' },
    { failure: '同步目标文件失败: private-token', kind: 'storage_write' },
    { failure: '写入目标文件失败: Access is denied (os error 5)', kind: 'permission' },
    { failure: '写入目标文件失败: no space left on device', kind: 'disk_space' },
    { failure: '媒体下载响应超时，请继续取回原结果', kind: 'timeout' },
    { failure: new Error('connection timed out https://private.example/private-token'), kind: 'timeout' },
    { failure: '媒体下载连接失败，请检查网络后继续取回原结果', kind: 'network' },
    { failure: '读取下载数据失败: private-token', kind: 'network' },
    { failure: 'forbidden path: C:/private/file.png', kind: 'path_access' },
    { failure: new Error('Access is denied (os error 5): C:/private/file.png'), kind: 'permission' },
    { failure: '目标磁盘空间不足，需要至少 999 字节', kind: 'disk_space' },
    { failure: 'No such file: C:/private/file.png', kind: 'missing_file' },
    { failure: '项目目录或本地媒体地址不可用', kind: 'missing_file' },
    { failure: '下载结果不是有效视频', kind: 'invalid_media' },
    { failure: '视频下载返回空文件', kind: 'invalid_media' },
    { failure: '原媒体连接或接口地址已变化，请检查原连接配置', kind: 'connection_changed' },
    { failure: '原连接已不存在', kind: 'connection_changed' },
    { failure: '媒体下载地址与厂商连接不同源', kind: 'connection_changed' },
    { failure: '原媒体连接尚未填写 API Key，请补填后继续保存', kind: 'missing_key' },
    { failure: new Error('unknown private-token C:/private/file.png https://private.example/file'), kind: 'unknown' },
  ])('exposes only safe structured delivery failure $kind', ({ failure, kind, status }) => {
    const error = new MediaPersistenceError(failure);
    expect(error.failureKind).toBe(kind);
    expect(error.httpStatus).toBe(status);
    expect(error).not.toHaveProperty('cause');
    expect(error.message).not.toMatch(/private-token|C:\/private|https?:\/\//);
    expect(JSON.stringify(error)).not.toMatch(/private-token|C:\/private|https?:\/\//);
    if (kind !== 'http') expect(error.httpStatus).toBeUndefined();
  });

  it('propagates blob write failures instead of replacing them with a generic failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([1]), {
      headers: { 'content-type': 'image/png' },
    }));
    mocks.writeFile.mockRejectedValueOnce('forbidden path');

    await expect(persistMediaUrlToProjectData(
      'blob:http://localhost/generated-image', 'project-1', 'ai-image',
    )).rejects.toThrow('应用拒绝访问项目文件');
  });

  it('keeps optional download failures nullable for existing callers', async () => {
    mocks.writeFile.mockRejectedValueOnce(new Error('write failed'));
    await expect(downloadUrlAndSave('data:image/png;base64,AQID', 'project-1', 'ai-image'))
      .resolves.toBeNull();
  });

  it('preserves cancellation without putting the abort reason in the error', async () => {
    const controller = new AbortController();
    controller.abort(new Error('private-token'));
    await expect(persistMediaUrlToProjectData(
      'https://cdn.example/generated.png', 'project-1', 'ai-image', undefined, { signal: controller.signal },
    )).rejects.toMatchObject({ name: 'AbortError', message: '媒体保存已取消' });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});

describe('project directory error propagation', () => {
  it('lets strict persistence receive the real directory error without logging paths', async () => {
    const core = await vi.importActual<typeof import('../../src/services/fs/core')>('../../src/services/fs/core');
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    core.setBaseDataDir(undefined);
    const failure = new Error('forbidden path: C:/private/user/project');
    mocks.exists.mockRejectedValueOnce(failure);
    const log = vi.spyOn(console, 'error');

    await expect(core.ensureProjectDataDir('project-1', { throwOnError: true })).rejects.toBe(failure);
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps directory failures nullable for existing callers', async () => {
    const core = await vi.importActual<typeof import('../../src/services/fs/core')>('../../src/services/fs/core');
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    core.setBaseDataDir(undefined);
    mocks.exists.mockRejectedValueOnce(new Error('forbidden path'));

    await expect(core.ensureProjectDataDir('project-1')).resolves.toBeNull();
  });
});
