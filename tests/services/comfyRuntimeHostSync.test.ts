import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigSaveOptions } from '../../src/services/storageService';
import { configWithoutSecrets } from '../../src/services/configPatch';
import { syncComfyRuntimeUrl } from '../../src/services/comfyRuntimeHostSync';
import { useAppStore } from '../../src/store/useAppStore';

const storage = vi.hoisted(() => ({
  saveConfig: vi.fn<(_config: unknown, options?: ConfigSaveOptions) => Promise<string[]>>(),
  syncAuthorizedDirectories: vi.fn(async () => undefined),
  setBaseDataDir: vi.fn(),
  isTauriEnv: () => false,
}));
vi.mock('../../src/services/fileService', () => storage);

const from = 'http://127.0.0.1:8188';
const other = 'http://127.0.0.1:8288';
const installation = '当前安装';

beforeEach(() => {
  storage.saveConfig.mockReset().mockResolvedValue([]);
  const initial = useAppStore.getInitialState();
  const config = { ...initial.config, comfyUIPath: installation, comfyUIUrl: from };
  const baseline = configWithoutSecrets(config);
  useAppStore.setState({ ...initial, config, configHydrated: true, configEditBaseline: baseline, configPersistedBaseline: baseline }, true);
});

afterEach(() => { useAppStore.setState(useAppStore.getInitialState(), true); });

describe('托管 ComfyUI 实例同步默认端口', () => {
  it.each([false, true])('前一端口正在落盘时切回原端口，仍保存最终地址。中途收到旧安装通知 %s', async (stale) => {
    let finish!: () => void;
    storage.saveConfig.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve([]); }));
    const first = syncComfyRuntimeUrl(8288, installation);
    await vi.waitFor(() => expect(storage.saveConfig).toHaveBeenCalledOnce());
    if (stale) await syncComfyRuntimeUrl(8388, '原安装');
    const last = syncComfyRuntimeUrl(8188, installation);
    finish();
    await Promise.all([first, last]);

    expect(storage.saveConfig).toHaveBeenCalledTimes(2);
    expect(storage.saveConfig.mock.calls[1][1]?.changes).toContainEqual({
      path: ['comfyUIUrl'], before: other, after: from,
    });
    expect(useAppStore.getState()).toMatchObject({
      config: { comfyUIUrl: from }, configEditBaseline: { comfyUIUrl: from },
      configPersistedBaseline: { comfyUIUrl: from }, configDirty: false,
    });
  });

  it('重复启动响应共用一次保存，已持久化的地址和旧安装不再写入', async () => {
    const change = syncComfyRuntimeUrl(8288, installation);
    expect(syncComfyRuntimeUrl(8288, installation)).toBe(change);
    await change;
    await syncComfyRuntimeUrl(8288, installation);
    await syncComfyRuntimeUrl(8188, '已移除');
    expect(storage.saveConfig).toHaveBeenCalledOnce();
    expect(useAppStore.getState().configEditBaseline.comfyUIUrl).toBe(other);
  });

  it('连续切换后再收到最后一次响应，只使用最后的端口', async () => {
    await Promise.all([8288, 8188, 8388, 8388].map((port) => syncComfyRuntimeUrl(port, installation)));
    expect(storage.saveConfig).toHaveBeenCalledTimes(3);
    expect(useAppStore.getState()).toMatchObject({
      config: { comfyUIUrl: 'http://127.0.0.1:8388' }, configDirty: false,
      configPersistedBaseline: { comfyUIUrl: 'http://127.0.0.1:8388' },
    });
  });

  it('拒绝无效端口和配置未加载时的通知，后续同步可正常重试', async () => {
    await expect(syncComfyRuntimeUrl(1023, installation)).rejects.toThrow('端口无效');
    useAppStore.setState({ configHydrated: false });
    await expect(syncComfyRuntimeUrl(8288, installation)).rejects.toThrow('配置尚未加载');
    expect(storage.saveConfig).not.toHaveBeenCalled();
    useAppStore.setState({ configHydrated: true });
    await syncComfyRuntimeUrl(8288, installation);
    expect(storage.saveConfig).toHaveBeenCalledOnce();
  });
});
