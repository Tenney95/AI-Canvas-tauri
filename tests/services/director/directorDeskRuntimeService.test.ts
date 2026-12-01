/**
 * directorDeskRuntimeService — 回归测试：directorDeskRuntimeService。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));

import {
  DIRECTOR_DESK_INSTALL_PROGRESS_EVENT,
  cancelDirectorDeskInstall,
  getDirectorDeskRuntimeStatus,
  installDirectorDeskRuntime,
  requiresDirectorDeskRuntime,
  removeDirectorDeskRuntime,
  subscribeDirectorDeskInstallProgress,
} from '../../../src/services/director/directorDeskRuntimeService';

describe('directorDeskRuntimeService', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.listen.mockReset();
  });

  it('requires the downloaded runtime in Tauri development and production webviews', () => {
    vi.stubGlobal('window', {});
    expect(requiresDirectorDeskRuntime()).toBe(false);

    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    expect(requiresDirectorDeskRuntime()).toBe(true);
  });

  it('maps runtime lifecycle operations to Tauri commands', async () => {
    mocks.invoke.mockResolvedValue({ installed: false });

    await getDirectorDeskRuntimeStatus();
    await installDirectorDeskRuntime();
    await cancelDirectorDeskInstall();
    await removeDirectorDeskRuntime();

    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'director_desk_runtime_status',
      'install_director_desk_runtime',
      'cancel_director_desk_install',
      'remove_director_desk_runtime',
    ]);
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, 'install_director_desk_runtime', {
      archivePath: null,
    });
  });

  it('passes a user-selected archive to the native installer', async () => {
    mocks.invoke.mockResolvedValue({ installed: true });

    await installDirectorDeskRuntime('D:\\Downloads\\director-desk-v0.3.2.tar.gz');

    expect(mocks.invoke).toHaveBeenCalledWith('install_director_desk_runtime', {
      archivePath: 'D:\\Downloads\\director-desk-v0.3.2.tar.gz',
    });
  });

  it('subscribes to typed install progress events', async () => {
    const unlisten = vi.fn();
    mocks.listen.mockResolvedValue(unlisten);
    const handler = vi.fn();

    await subscribeDirectorDeskInstallProgress(handler);

    expect(mocks.listen).toHaveBeenCalledWith(
      DIRECTOR_DESK_INSTALL_PROGRESS_EVENT,
      expect.any(Function),
    );
    const eventHandler = mocks.listen.mock.calls[0]?.[1] as (event: { payload: unknown }) => void;
    eventHandler({
      payload: { stage: 'downloading', transferredBytes: 10, totalBytes: 100 },
    });
    expect(handler).toHaveBeenCalledWith({
      stage: 'downloading',
      transferredBytes: 10,
      totalBytes: 100,
    });
  });
});
