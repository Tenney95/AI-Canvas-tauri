import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readBoundedProjectFile, readVerifiedProjectFile, sha256Hex, writeImmutableProjectFile,
} from '../../src/services/fs/projectFiles';

const io = vi.hoisted(() => ({
  owner: vi.fn((key: string): string | undefined => 'owner-' + key),
  locate: vi.fn(async (key: string) => '/data/' + key),
  ensure: vi.fn(async () => '/data/a'),
  read: vi.fn(async (_path: string) => new Uint8Array([1, 2, 3])),
}));

vi.mock('../../src/services/fs/core', () => ({
  isTauriEnv: () => true,
  joinPath: (...parts: string[]) => parts.join('/'),
  getNativeProjectOwner: io.owner,
  getProjectDataDir: io.locate,
  ensureProjectDataDir: io.ensure,
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: io.read,
  exists: async () => true,
  lstat: async (file: string) => ({
    isDirectory: !file.endsWith('.glb'), isFile: file.endsWith('.glb'), isSymlink: false, size: 3,
  }),
}));

const queueFull = '文件任务队列已满，请稍后重试';
let sha256: string;
function file(projectId = 'a', id = 0) {
  return {
    projectId, maxBytes: 10,
    reference: { relativePath: 'director/library/mesh-' + id + '.glb', sha256, bytes: 3 },
  };
}

describe('cinema project asset directory reads', () => {
  beforeEach(async () => {
    io.owner.mockReset();
    io.locate.mockReset();
    io.read.mockReset();
    io.ensure.mockReset();
    sha256 = await sha256Hex(new Uint8Array([1, 2, 3]));
  });

  it('shares only the outstanding native lookup for 16 clips and still checks each digest', async () => {
    const requests = Array.from({ length: 16 }, (_, i) => file('a', i));
    requests[11].reference.sha256 = '0'.repeat(64);
    const results = await Promise.allSettled(requests.map(readVerifiedProjectFile));
    expect(io.locate).toHaveBeenCalledTimes(1);
    expect(io.read).toHaveBeenCalledTimes(16);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(15);
    expect(results[11]).toMatchObject({ status: 'rejected', reason: { name: 'ProjectFileError' } });
    await readVerifiedProjectFile(file());
    expect(io.locate).toHaveBeenCalledTimes(2);
  });

  it('keeps simultaneous canvases distinct and never caches a moved root', async () => {
    await Promise.all(['a', 'b', 'b', 'a'].map(key => readVerifiedProjectFile(file(key))));
    expect(io.locate).toHaveBeenCalledTimes(2);
    expect(io.read).toHaveBeenCalledWith('/data/b/director/library/mesh-0.glb');
    io.locate.mockResolvedValueOnce('/moved');
    await readVerifiedProjectFile(file());
    expect(io.read).toHaveBeenLastCalledWith('/moved/director/library/mesh-0.glb');
  });

  it.each([queueFull, new Error('存储探测繁忙，请稍后重试')])('retries a transient busy probe once (%s)', async busy => {
    io.locate.mockRejectedValueOnce(busy);
    const data = await Promise.all([readVerifiedProjectFile(file()), readVerifiedProjectFile(file())]);
    expect(data).toHaveLength(2);
    expect(io.locate).toHaveBeenCalledTimes(2);
  });

  it('bounds the retry, clears a failure and does not retry other errors or writes', async () => {
    io.locate.mockRejectedValueOnce(queueFull).mockRejectedValueOnce(queueFull);
    await expect(readVerifiedProjectFile(file())).rejects.toThrow('无法定位');
    expect(io.locate).toHaveBeenCalledTimes(2);
    io.locate.mockRejectedValueOnce('无权限').mockRejectedValueOnce(new DOMException(queueFull, 'AbortError'));
    await expect(readVerifiedProjectFile(file())).rejects.toThrow('无法定位');
    await expect(readVerifiedProjectFile(file())).rejects.toThrow('无法定位');
    expect(io.locate).toHaveBeenCalledTimes(4);
    expect(io.read).not.toHaveBeenCalled();
    await readVerifiedProjectFile(file());
    io.ensure.mockRejectedValueOnce(queueFull);
    await expect(writeImmutableProjectFile({ ...file(), data: new Uint8Array([1, 2, 3]) })).rejects.toThrow('无法定位');
    expect(io.ensure).toHaveBeenCalledTimes(1);
  });

  it('discards a stale result and never retries after project ownership changes', async () => {
    io.locate.mockImplementationOnce(async () => {
      io.owner.mockReturnValue('replacement');
      return '/stale';
    });
    await expect(readVerifiedProjectFile(file())).rejects.toThrow('无法定位');
    io.locate.mockImplementationOnce(async () => {
      io.owner.mockReturnValue(undefined);
      throw new Error(queueFull);
    });
    await expect(readVerifiedProjectFile(file())).rejects.toThrow('无法定位');
    expect(io.locate).toHaveBeenCalledTimes(2);
    expect(io.read).not.toHaveBeenCalled();
  });

  it('does not coalesce bounded media reads with verified cinema files', async () => {
    const media = { projectId: 'a', relativePath: 'images/part.glb', maxBytes: 10 };
    await Promise.all([
      readVerifiedProjectFile(file()), readBoundedProjectFile(media),
      readVerifiedProjectFile(file()), readBoundedProjectFile(media),
    ]);
    expect(io.locate).toHaveBeenCalledTimes(3);
    expect(io.read).toHaveBeenCalledTimes(4);
    io.locate.mockRejectedValueOnce(queueFull);
    await expect(readBoundedProjectFile(media)).rejects.toThrow('无法定位');
    expect(io.locate).toHaveBeenCalledTimes(4);
  });

  it('preserves independent legacy root lookups without a registered owner', async () => {
    io.owner.mockReturnValue(undefined);
    await Promise.all([readVerifiedProjectFile(file()), readVerifiedProjectFile(file())]);
    expect(io.locate).toHaveBeenCalledTimes(2);
    expect(io.read).toHaveBeenCalledTimes(2);
  });
});
