import { mkdtemp, mkdir, writeFile, lstat, readdir, rm, rmdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { removeEmptyProjectGroupFolder } from '../../src/services/fs/core';

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async (path: string) => lstat(path).then(() => true, () => false),
  lstat: async (path: string) => {
    const stat = await lstat(path);
    return { isDirectory: stat.isDirectory(), isSymlink: stat.isSymbolicLink() };
  },
  readDir: readdir,
  // Deliberately do not provide a recursive remove for the app operation.
  remove: rmdir,
}));
vi.mock('@tauri-apps/api/core', async (actual) => ({
  ...await actual<typeof import('@tauri-apps/api/core')>(), isTauri: () => true,
}));

it('removes only an empty retired directory in a disposable real filesystem', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  const temp = tmpdir();
  const root = await mkdtemp(join(temp, 'aicanvas-clipboard-ungroup-'));
  const empty = join(root, 'Empty'), nonempty = join(root, 'Keep');
  try {
    await Promise.all([mkdir(empty), mkdir(nonempty)]);
    const sentinel = join(nonempty, 'unrelated.png');
    await writeFile(sentinel, 'unrelated user bytes');
    await removeEmptyProjectGroupFolder(root, 'Empty');
    await removeEmptyProjectGroupFolder(root, 'Keep');
    await expect(lstat(empty)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(sentinel, 'utf8')).resolves.toBe('unrelated user bytes');
  } finally {
    vi.unstubAllGlobals();
    const abs = root.replaceAll('\\', '/').toLowerCase();
    const expected = temp.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() + '/aicanvas-clipboard-ungroup-';
    if (abs.startsWith(expected) && !abs.slice(expected.length).includes('/')) {
      await rm(root, { recursive: true, force: true });
    }
  }
});
