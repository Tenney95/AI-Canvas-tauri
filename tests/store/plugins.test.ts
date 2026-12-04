/**
 * plugins — 回归测试：插件由用户安装。
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { InstalledPlugin } from '../../src/types/plugin';

const nativeMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));
const dbMocks = vi.hoisted(() => ({
  deletePluginFromDb: vi.fn(),
  getAllPlugins: vi.fn(),
  savePluginToDb: vi.fn(),
}));
const resourceMocks = vi.hoisted(() => ({
  clearPluginResources: vi.fn(),
}));
const protocolMocks = vi.hoisted(() => ({ revokePluginProtocolPresets: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => nativeMocks);
vi.mock('../../src/services/indexedDbService', () => dbMocks);
vi.mock('../../src/services/plugins/pluginResourceService', () => resourceMocks);
vi.mock('../../src/services/plugins/pluginProtocolPresetService', async (original) => ({
  ...await original<typeof import('../../src/services/plugins/pluginProtocolPresetService')>(), ...protocolMocks,
}));

import { createPluginSlice } from '../../src/store/store.plugins';

const pythonManifestText = JSON.stringify({
  apiVersion: 1,
  runtime: 'python',
  id: 'com.example.python-tool',
  name: 'Python 工具',
  version: '1.0.0',
  category: 'content',
  entry: 'main.py',
  permissions: ['node.read', 'node.write'],
  contributes: {
    nodeTools: [{
      id: 'uppercase',
      title: '转大写',
      placements: ['node-context-menu'],
      nodeTypes: ['ai-text'],
      inputFields: ['output'],
      output: { mode: 'update-current', fields: ['output'] },
    }],
  },
});

const pythonSource = 'define_plugin({"tools": {"uppercase": lambda input_value: {"data": {"output": "ok"}}}})';
const SOURCE_DIGEST_A = 'a'.repeat(64);
const SOURCE_DIGEST_B = 'b'.repeat(64);
const REVISION_DIGEST_A = 'c'.repeat(64);
const REVISION_DIGEST_B = 'd'.repeat(64);
const deliveredSourceDigest = SOURCE_DIGEST_B;
const deliveredUiDigest = createHash('sha256').update('ui source').digest('hex');
const deliveredManifest = JSON.stringify({
  apiVersion: 2,
  id: 'example.desktop-delivery',
  runtime: 'javascript',
  name: '桌面插件',
  version: '0.1.0',
  category: 'workflow',
  entry: 'main.js',
  permissions: ['ui.custom', 'node.read', 'node.write'],
  ui: { entry: 'ui.js', integrity: deliveredUiDigest, exports: { exampleAction: 'ExampleAction' } },
  contributes: { nodeTools: [{
    id: 'example-action',
    title: '示例工具',
    dialog: { fields: [], ui: 'exampleAction' },
    placements: ['node-context-menu'],
    nodeTypes: ['ai-text'],
    inputFields: ['output'],
    output: { mode: 'update-current', fields: ['output'] },
  }] },
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createInstalledPluginFixture(id: string): InstalledPlugin {
  return {
    id,
    sourceDigest: SOURCE_DIGEST_A,
    revisionDigest: REVISION_DIGEST_A,
    source: 'definePlugin({ tools: {} });',
    enabled: true,
    installedAt: 1,
    updatedAt: 1,
    manifest: {
      apiVersion: 1,
      runtime: 'javascript',
      id,
      name: id,
      version: '1.0.0',
      category: 'utility',
      entry: 'main.js',
      permissions: [],
      contributes: { nodeTools: [] },
    },
  };
}

function mockNativeSuccess(sourceDigest = SOURCE_DIGEST_A, revisionDigest = REVISION_DIGEST_A): void {
  nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === 'stage_plugin_revision') {
      const manifest = args.manifest as { id: string };
      return { pluginId: manifest.id, sourceDigest, revisionDigest };
    }
    return null;
  });
}

function createSlice(initialPlugins: InstalledPlugin[] = []) {
  let state = {
    installedPlugins: initialPlugins,
    showToast: vi.fn(),
  } as unknown as AppState;
  const set = (next: Partial<AppState> | ((current: AppState) => Partial<AppState>)) => {
    const patch = typeof next === 'function' ? next(state) : next;
    state = { ...state, ...patch };
  };
  const slice = createPluginSlice(set as never, () => state, {} as never);
  state = { ...state, ...slice, installedPlugins: initialPlugins };
  return { slice, getState: () => state };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockNativeSuccess();
  dbMocks.savePluginToDb.mockResolvedValue(undefined);
  dbMocks.getAllPlugins.mockResolvedValue([]);
  dbMocks.deletePluginFromDb.mockResolvedValue(undefined);
});

describe('插件由用户安装', () => {
  it('installs the delivered revision once, then reuses or re-enables it', async () => {
    const { slice, getState } = createSlice();
    mockNativeSuccess(deliveredSourceDigest);
    const install = () => slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest, uiSource: 'ui source',
    });
    await expect(install()).resolves.toEqual({ changed: true, revisionDigest: REVISION_DIGEST_A });
    await expect(install()).resolves.toEqual({ changed: false, revisionDigest: REVISION_DIGEST_A });
    expect(nativeMocks.invoke.mock.calls.filter(([command]) => command === 'stage_plugin_revision')).toHaveLength(1);
    await slice.setPluginEnabled('example.desktop-delivery', false);
    await expect(install()).resolves.toEqual({ changed: true, revisionDigest: REVISION_DIGEST_A });
    expect(getState().installedPlugins[0].enabled).toBe(true);
  });

  it('keeps a different installed version intact', async () => {
    const existing = createInstalledPluginFixture('example.desktop-delivery');
    const { slice, getState } = createSlice([existing]);
    await expect(slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest, uiSource: 'ui source',
    }))
      .rejects.toThrow('已安装其他版本');
    expect(getState().installedPlugins).toEqual([existing]);
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
  });

  it('checks the delivered UI before re-enabling an identical disabled revision', async () => {
    const { slice, getState } = createSlice();
    mockNativeSuccess(deliveredSourceDigest);
    await slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest, uiSource: 'ui source',
    });
    await slice.setPluginEnabled('example.desktop-delivery', false);
    nativeMocks.invoke.mockClear();
    await expect(slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest, uiSource: 'different UI',
    })).rejects.toThrow('界面文件与清单不一致');
    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
  });

  it('replaces an older build of the same plugin version through the native activation flow', async () => {
    const existing = createInstalledPluginFixture('example.desktop-delivery');
    existing.manifest.version = '0.1.0';
    const { slice, getState } = createSlice([existing]);
    mockNativeSuccess(deliveredSourceDigest, REVISION_DIGEST_B);
    await expect(slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest, uiSource: 'ui source',
    }))
      .resolves.toEqual({ changed: true, revisionDigest: REVISION_DIGEST_B });
    expect(getState().installedPlugins).toMatchObject([{
      installedAt: existing.installedAt, sourceDigest: deliveredSourceDigest, enabled: true,
    }]);
    expect(nativeMocks.invoke).toHaveBeenCalledWith('activate_plugin_revision', {
      pluginId: existing.id, sourceDigest: deliveredSourceDigest, revisionDigest: REVISION_DIGEST_B, enabled: true,
    });
  });

  it('rolls back native staging when the sender withdraws a delivery during approval', async () => {
    const { slice, getState } = createSlice();
    const stageEntered = createDeferred<void>();
    const approval = createDeferred<void>();
    const withdrawn = new Error('投递已撤回');
    let current = true;
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command !== 'stage_plugin_revision') return null;
      stageEntered.resolve();
      await approval.promise;
      return { pluginId: 'example.desktop-delivery', sourceDigest: deliveredSourceDigest, revisionDigest: REVISION_DIGEST_B };
    });

    const install = slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest,
      uiSource: 'ui source',
      async assertDeliveryCurrent() { if (!current) throw withdrawn; },
    });
    const rejected = expect(install).rejects.toBe(withdrawn);
    await stageEntered.promise;
    current = false;
    approval.resolve();

    await rejected;
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
    expect(nativeMocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'stage_plugin_revision', 'remove_plugin_registration',
    ]);
    expect(getState().installedPlugins).toEqual([]);
  });

  it('refuses a delivery when its reviewed revision changed before the installation transaction', async () => {
    const existing = createInstalledPluginFixture('example.desktop-delivery');
    const { slice, getState } = createSlice([existing]);
    await expect(slice.installDeliveredPluginBundle(deliveredManifest, 'source', {
      expectedSourceDigest: deliveredSourceDigest, uiSource: 'ui source', reviewedRevision: REVISION_DIGEST_B,
    })).rejects.toThrow('在确认后发生变化');
    expect(getState().installedPlugins).toEqual([existing]);
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
  });

  it('installs protocol-only packages and revokes calls before disable, uninstall, repair and reload', async () => {
    const manifestText = JSON.stringify({ apiVersion: 2, id: 'example.responses', name: 'Responses', version: '1.0.0', category: 'utility',
      runtime: 'javascript', entry: 'main.js', permissions: [], requiredCapabilities: ['model.protocolPresets'], contributes: { nodeTools: [],
        modelProtocols: [{ id: 'responses', name: 'Responses', category: 'text', adapter: 'openai-responses' }] } });
    const { slice, getState } = createSlice();
    const installed = await slice.installPluginBundle(manifestText, 'definePlugin({ tools: {} });');
    expect(getState().installedPlugins[0].manifest.contributes.modelProtocols).toHaveLength(1);
    await slice.setPluginEnabled(installed.id, false);
    expect(protocolMocks.revokePluginProtocolPresets).toHaveBeenCalledWith(installed.id);
    protocolMocks.revokePluginProtocolPresets.mockClear();
    await slice.deletePlugin(installed.id);
    expect(protocolMocks.revokePluginProtocolPresets).toHaveBeenCalledWith(installed.id);
    protocolMocks.revokePluginProtocolPresets.mockClear();
    await slice.repairPluginRegistry();
    expect(protocolMocks.revokePluginProtocolPresets).toHaveBeenCalledWith();
    protocolMocks.revokePluginProtocolPresets.mockClear();
    dbMocks.getAllPlugins.mockResolvedValue([installed]);
    await slice.loadPlugins();
    expect(protocolMocks.revokePluginProtocolPresets).toHaveBeenCalledWith();
    expect(getState().installedPlugins[0].manifest.contributes.modelProtocols).toEqual(installed.manifest.contributes.modelProtocols);
  });
  it('revokes dependent grants but preserves their configured enabled choice', async () => {
    const base = createInstalledPluginFixture('example.base');
    const dependent = createInstalledPluginFixture('example.dependent');
    dependent.manifest.apiVersion = 2;
    dependent.manifest.requiredCapabilities = ['plugin.dependencies'];
    dependent.manifest.dependencies = [{ pluginId: base.id }];
    const { slice, getState } = createSlice([base, dependent]);
    await slice.setPluginEnabled(base.id, false);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(base.id);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(dependent.id);
    expect(protocolMocks.revokePluginProtocolPresets).toHaveBeenCalledWith(dependent.id);
    expect(getState().installedPlugins.find((item) => item.id === dependent.id)?.enabled).toBe(true);
    nativeMocks.invoke.mockClear();
    await expect(slice.setPluginEnabled(dependent.id, true)).rejects.toThrow('依赖');
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
  });
  it('starts with no built-in plugins', () => {
    const { slice } = createSlice();

    expect(slice.installedPlugins).toEqual([]);
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
  });

  it('does not seed plugins when repeatedly loading an empty installation database', async () => {
    const { slice, getState } = createSlice();

    await slice.loadPlugins();
    expect(getState().installedPlugins).toEqual([]);

    await slice.loadPlugins();
    expect(getState().installedPlugins).toEqual([]);
    expect(dbMocks.getAllPlugins).toHaveBeenCalledTimes(2);
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
    expect(dbMocks.deletePluginFromDb).not.toHaveBeenCalled();
  });

  it('restores enabled API v2 plugins through native registration without staging source again', async () => {
    const installed = createInstalledPluginFixture('com.example.api-v2');
    installed.manifest.apiVersion = 2;
    installed.manifest.requiredCapabilities = ['javascript.async'];
    dbMocks.getAllPlugins.mockResolvedValue([installed]);
    const { slice, getState } = createSlice();
    await slice.loadPlugins();
    expect(getState().installedPlugins).toEqual([installed]);
    expect(nativeMocks.invoke).toHaveBeenCalledExactlyOnceWith('ensure_plugin_registration', {
      pluginId: installed.id, sourceDigest: SOURCE_DIGEST_A,
      revisionDigest: REVISION_DIGEST_A, enabled: true,
    });
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
  });

  it('keeps unsupported persisted API versions disabled', async () => {
    const installed = createInstalledPluginFixture('com.example.future-api');
    installed.manifest.apiVersion = 3 as InstalledPlugin['manifest']['apiVersion'];
    dbMocks.getAllPlugins.mockResolvedValue([installed]);
    const { slice, getState } = createSlice();
    await slice.loadPlugins();
    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(nativeMocks.invoke).not.toHaveBeenCalledWith('ensure_plugin_registration', expect.anything());
    expect(dbMocks.savePluginToDb).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});

describe('可信 Python 插件状态边界', () => {
  it('requires explicit confirmation before installing Python code', async () => {
    const { slice, getState } = createSlice();

    await expect(slice.installPluginBundle(pythonManifestText, pythonSource))
      .rejects.toThrow('必须确认');
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
    expect(nativeMocks.invoke).not.toHaveBeenCalled();

    await slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
      expectedSourceDigest: SOURCE_DIGEST_A,
    });
    expect(getState().installedPlugins[0].manifest.runtime).toBe('python');
    expect(getState().installedPlugins[0].sourceDigest).toBe(SOURCE_DIGEST_A);
    expect(dbMocks.savePluginToDb).toHaveBeenCalledTimes(1);
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(1, 'stage_plugin_revision', {
      manifest: expect.objectContaining({ id: 'com.example.python-tool' }),
      source: pythonSource,
      uiSource: undefined,
      resourcePayloads: [],
    });
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(2, 'activate_plugin_revision', {
      pluginId: 'com.example.python-tool',
      sourceDigest: SOURCE_DIGEST_A,
      revisionDigest: REVISION_DIGEST_A,
      enabled: true,
    });
  });

  it('rejects a staged revision whose digest differs from the user-confirmed source', async () => {
    mockNativeSuccess(SOURCE_DIGEST_B);
    const { slice, getState } = createSlice();

    await expect(slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
      expectedSourceDigest: SOURCE_DIGEST_A,
    })).rejects.toThrow('摘要与用户确认的版本不一致');

    expect(getState().installedPlugins).toHaveLength(0);
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
    expect(nativeMocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'stage_plugin_revision',
      'remove_plugin_registration',
    ]);
    expect(dbMocks.deletePluginFromDb).toHaveBeenCalledWith('com.example.python-tool');
  });

  it('cleans a possibly staged first install when the stage IPC rejects', async () => {
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'stage_plugin_revision') throw new Error('暂存响应丢失');
      return null;
    });
    const { slice, getState } = createSlice();

    await expect(slice.installPluginBundle(
      pythonManifestText,
      pythonSource,
      { trustedPythonConfirmed: true },
    )).rejects.toThrow('暂存响应丢失');

    expect(nativeMocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      'stage_plugin_revision',
      'remove_plugin_registration',
    ]);
    expect(dbMocks.deletePluginFromDb).toHaveBeenCalledWith('com.example.python-tool');
    expect(getState().installedPlugins).toHaveLength(0);
  });

  it.each([
    '已取消插件目录授权，未继续本次操作',
    '已取消 Windows 插件目录授权，未继续安装',
  ])('does not request directory access again when restoring after cancellation: %s', async (message) => {
    const previous = {
      ...createInstalledPluginFixture('com.example.python-tool'),
      source: pythonSource,
      manifest: JSON.parse(pythonManifestText),
    } as InstalledPlugin;
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'stage_plugin_revision') {
        throw new Error(message);
      }
      return null;
    });
    const { slice, getState } = createSlice([previous]);

    await expect(slice.installPluginBundle(
      pythonManifestText,
      `${pythonSource}\n# updated`,
      { trustedPythonConfirmed: true },
    )).rejects.toThrow(message);

    expect(nativeMocks.invoke.mock.calls).toEqual([
      ['stage_plugin_revision', {
        manifest: expect.objectContaining({ id: previous.id }),
        source: `${pythonSource}\n# updated`,
        uiSource: undefined,
        resourcePayloads: [],
      }],
      ['activate_plugin_revision', {
        pluginId: previous.id,
        sourceDigest: previous.sourceDigest,
        revisionDigest: previous.revisionDigest,
        enabled: previous.enabled,
      }],
    ]);
    expect(dbMocks.savePluginToDb).toHaveBeenCalledExactlyOnceWith(previous);
    expect(getState().installedPlugins).toEqual([previous]);
    expect(resourceMocks.clearPluginResources).not.toHaveBeenCalled();
  });

  it('cleans staged native state and restores the previous DB record when saving the update fails', async () => {
    const previous = {
      ...createInstalledPluginFixture('com.example.python-tool'),
      source: pythonSource,
      manifest: JSON.parse(pythonManifestText),
    } as InstalledPlugin;
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'stage_plugin_revision') {
        return { pluginId: previous.id, sourceDigest: SOURCE_DIGEST_B, revisionDigest: REVISION_DIGEST_B };
      }
      return null;
    });
    dbMocks.savePluginToDb.mockImplementation(async (plugin: InstalledPlugin) => {
      if (plugin.sourceDigest === SOURCE_DIGEST_B) throw new Error('IndexedDB save failed');
    });
    const { slice, getState } = createSlice([previous]);

    await expect(slice.installPluginBundle(
      pythonManifestText,
      `${pythonSource}\n# updated`,
      { trustedPythonConfirmed: true },
    )).rejects.toThrow('IndexedDB save failed');

    expect(nativeMocks.invoke.mock.calls).toEqual([
      ['stage_plugin_revision', expect.objectContaining({ source: `${pythonSource}\n# updated` })],
      ['activate_plugin_revision', {
        pluginId: previous.id,
        sourceDigest: SOURCE_DIGEST_A,
        revisionDigest: REVISION_DIGEST_A,
        enabled: true,
      }],
    ]);
    expect(dbMocks.savePluginToDb).toHaveBeenLastCalledWith(previous);
    expect(getState().installedPlugins).toEqual([previous]);
  });

  it('serializes concurrent installs of the same plugin through activation and Store commit', async () => {
    const firstStage = createDeferred<void>();
    const updatedSource = `${pythonSource}\n# updated`;
    const events: string[] = [];
    let activeStages = 0;
    let maxActiveStages = 0;
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'stage_plugin_revision') {
        const isFirst = args.source === pythonSource;
        activeStages += 1;
        maxActiveStages = Math.max(maxActiveStages, activeStages);
        events.push(`native.stage:${isFirst ? 'a' : 'b'}`);
        if (isFirst) await firstStage.promise;
        activeStages -= 1;
        const manifest = args.manifest as { id: string };
        return {
          pluginId: manifest.id,
          sourceDigest: isFirst ? SOURCE_DIGEST_A : SOURCE_DIGEST_B,
          revisionDigest: isFirst ? REVISION_DIGEST_A : REVISION_DIGEST_B,
        };
      }
      if (command === 'activate_plugin_revision') {
        events.push(`native.activate:${String(args.sourceDigest).slice(0, 1)}`);
      }
      return null;
    });
    dbMocks.savePluginToDb.mockImplementation(async (plugin: InstalledPlugin) => {
      events.push(`db.save:${plugin.sourceDigest?.slice(0, 1)}`);
    });
    const { slice, getState } = createSlice();

    const firstInstall = slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
      expectedSourceDigest: SOURCE_DIGEST_A,
    });
    const secondInstall = slice.installPluginBundle(pythonManifestText, updatedSource, {
      trustedPythonConfirmed: true,
      expectedSourceDigest: SOURCE_DIGEST_B,
    });

    await vi.waitFor(() => expect(events).toEqual(['native.stage:a']));
    expect(nativeMocks.invoke).toHaveBeenCalledTimes(1);
    firstStage.resolve(undefined);
    const [firstPlugin, secondPlugin] = await Promise.all([firstInstall, secondInstall]);

    expect(maxActiveStages).toBe(1);
    expect(events).toEqual([
      'native.stage:a',
      'db.save:a',
      'native.activate:a',
      'native.stage:b',
      'db.save:b',
      'native.activate:b',
    ]);
    expect(firstPlugin.sourceDigest).toBe(SOURCE_DIGEST_A);
    expect(secondPlugin).toMatchObject({ source: updatedSource, sourceDigest: SOURCE_DIGEST_B });
    expect(dbMocks.savePluginToDb).toHaveBeenLastCalledWith(secondPlugin);
    expect(nativeMocks.invoke).toHaveBeenLastCalledWith('activate_plugin_revision', {
      pluginId: secondPlugin.id,
      sourceDigest: SOURCE_DIGEST_B,
      revisionDigest: REVISION_DIGEST_B,
      enabled: true,
    });
    expect(getState().installedPlugins).toEqual([secondPlugin]);
  });

  it('does not block mutations for a different plugin id', async () => {
    const firstNativeCall = createDeferred<void>();
    const first = createInstalledPluginFixture('com.example.first');
    const second = createInstalledPluginFixture('com.example.second');
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'set_plugin_registration_enabled' && args.pluginId === first.id) {
        await firstNativeCall.promise;
      }
      return null;
    });
    const { slice, getState } = createSlice([first, second]);

    const firstToggle = slice.setPluginEnabled(first.id, false);
    await vi.waitFor(() => expect(nativeMocks.invoke).toHaveBeenCalledWith(
      'set_plugin_registration_enabled',
      { pluginId: first.id, enabled: false },
    ));
    try {
      await slice.setPluginEnabled(second.id, false);
      expect(getState().installedPlugins.find((plugin) => plugin.id === first.id)?.enabled).toBe(false);
      expect(getState().installedPlugins.find((plugin) => plugin.id === second.id)?.enabled).toBe(false);
    } finally {
      firstNativeCall.resolve(undefined);
    }
    await firstToggle;
  });

  it('revokes the previous Store lease and grants while update activation is pending', async () => {
    const { slice: installer } = createSlice();
    const previous = await installer.installPluginBundle(
      pythonManifestText,
      pythonSource,
      { trustedPythonConfirmed: true },
    );
    const activation = createDeferred<void>();
    const grantedPluginIds = new Set([previous.id]);
    vi.clearAllMocks();
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'stage_plugin_revision') {
        return { pluginId: previous.id, sourceDigest: SOURCE_DIGEST_B, revisionDigest: REVISION_DIGEST_B };
      }
      if (command === 'activate_plugin_revision' && args.sourceDigest === SOURCE_DIGEST_B) {
        return activation.promise;
      }
      return null;
    });
    dbMocks.savePluginToDb.mockResolvedValue(undefined);
    resourceMocks.clearPluginResources.mockImplementation((pluginId: string) => {
      grantedPluginIds.delete(pluginId);
    });
    const { slice, getState } = createSlice([previous]);

    const update = slice.installPluginBundle(
      pythonManifestText,
      `${pythonSource}\n# updated`,
      { trustedPythonConfirmed: true },
    );
    await vi.waitFor(() => expect(nativeMocks.invoke).toHaveBeenCalledWith(
      'activate_plugin_revision',
      {
        pluginId: previous.id,
        sourceDigest: SOURCE_DIGEST_B,
        revisionDigest: REVISION_DIGEST_B,
        enabled: true,
      },
    ));

    expect(getState().installedPlugins[0]).toMatchObject({
      id: previous.id,
      sourceDigest: SOURCE_DIGEST_A,
      enabled: false,
    });
    expect(grantedPluginIds.has(previous.id)).toBe(false);
    expect(protocolMocks.revokePluginProtocolPresets).toHaveBeenCalledWith(previous.id);

    activation.resolve(undefined);
    const installed = await update;
    expect(getState().installedPlugins).toEqual([installed]);
  });

  it('rolls native activation and IndexedDB back to the previous plugin when activation fails', async () => {
    const { slice: installer } = createSlice();
    const previous = await installer.installPluginBundle(
      pythonManifestText,
      pythonSource,
      { trustedPythonConfirmed: true },
    );
    const events: string[] = [];
    vi.clearAllMocks();
    dbMocks.savePluginToDb.mockImplementation(async () => { events.push('db.save'); });
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      events.push(command);
      if (command === 'stage_plugin_revision') {
        const manifest = args.manifest as { id: string };
        return { pluginId: manifest.id, sourceDigest: SOURCE_DIGEST_B, revisionDigest: REVISION_DIGEST_B };
      }
      if (command === 'activate_plugin_revision' && args.sourceDigest === SOURCE_DIGEST_B) {
        throw new Error('原生激活失败');
      }
      return null;
    });
    const { slice, getState } = createSlice([previous]);

    await expect(slice.installPluginBundle(
      pythonManifestText,
      `${pythonSource}\n# updated`,
      { trustedPythonConfirmed: true },
    )).rejects.toThrow('原生激活失败');

    expect(events).toEqual([
      'stage_plugin_revision',
      'db.save',
      'activate_plugin_revision',
      'activate_plugin_revision',
      'db.save',
    ]);
    expect(nativeMocks.invoke).toHaveBeenNthCalledWith(3, 'activate_plugin_revision', {
      pluginId: previous.id,
      sourceDigest: previous.sourceDigest,
      revisionDigest: previous.revisionDigest,
      enabled: previous.enabled,
    });
    expect(dbMocks.savePluginToDb).toHaveBeenLastCalledWith(previous);
    expect(getState().installedPlugins).toEqual([previous]);
  });

  it('removes a first-time native registration when activation fails', async () => {
    const events: string[] = [];
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      events.push(command);
      if (command === 'stage_plugin_revision') {
        const manifest = args.manifest as { id: string };
        return { pluginId: manifest.id, sourceDigest: SOURCE_DIGEST_A, revisionDigest: REVISION_DIGEST_A };
      }
      if (command === 'activate_plugin_revision') throw new Error('原生激活失败');
      return null;
    });
    dbMocks.savePluginToDb.mockImplementation(async () => { events.push('db.save'); });
    dbMocks.deletePluginFromDb.mockImplementation(async () => { events.push('db.delete'); });
    const { slice, getState } = createSlice();

    await expect(slice.installPluginBundle(
      pythonManifestText,
      pythonSource,
      { trustedPythonConfirmed: true },
    )).rejects.toThrow('原生激活失败');

    expect(events).toEqual([
      'stage_plugin_revision',
      'db.save',
      'activate_plugin_revision',
      'remove_plugin_registration',
      'db.delete',
    ]);
    expect(getState().installedPlugins).toHaveLength(0);
  });

  it('reports both activation and native rollback failures without committing the new plugin', async () => {
    const { slice: installer } = createSlice();
    const previous = await installer.installPluginBundle(
      pythonManifestText,
      pythonSource,
      { trustedPythonConfirmed: true },
    );
    vi.clearAllMocks();
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'stage_plugin_revision') {
        const manifest = args.manifest as { id: string };
        return { pluginId: manifest.id, sourceDigest: SOURCE_DIGEST_B, revisionDigest: REVISION_DIGEST_B };
      }
      if (command === 'activate_plugin_revision' && args.sourceDigest === SOURCE_DIGEST_B) {
        throw new Error('原生激活失败');
      }
      if (command === 'activate_plugin_revision' && args.sourceDigest === SOURCE_DIGEST_A) {
        throw new Error('原生回滚失败');
      }
      return null;
    });
    dbMocks.savePluginToDb.mockResolvedValue(undefined);
    const { slice, getState } = createSlice([previous]);

    await expect(slice.installPluginBundle(
      pythonManifestText,
      `${pythonSource}\n# updated`,
      { trustedPythonConfirmed: true },
    )).rejects.toThrow('原生激活失败；恢复原生插件注册失败：原生回滚失败');

    expect(dbMocks.savePluginToDb).toHaveBeenLastCalledWith(previous);
    expect(getState().installedPlugins).toEqual([{ ...previous, enabled: false }]);
  });

  it('requires a fresh confirmation when re-enabling a Python plugin', async () => {
    const installed = createSlice().slice;
    const plugin = await installed.installPluginBundle(
      pythonManifestText,
      pythonSource,
      { trustedPythonConfirmed: true },
    );
    const disabledPlugin = { ...plugin, enabled: false };
    const { slice, getState } = createSlice([disabledPlugin]);
    const events: string[] = [];
    vi.clearAllMocks();
    nativeMocks.invoke.mockImplementation(async (command: string) => { events.push(command); return null; });
    dbMocks.savePluginToDb.mockImplementation(async () => { events.push('db.save'); });

    await expect(slice.setPluginEnabled(plugin.id, true)).rejects.toThrow('必须确认');
    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(events).toEqual([]);

    await slice.setPluginEnabled(plugin.id, true, { trustedPythonConfirmed: true });
    expect(getState().installedPlugins[0].enabled).toBe(true);
    expect(events).toEqual(['activate_plugin_revision', 'db.save']);
    expect(nativeMocks.invoke).toHaveBeenCalledWith('activate_plugin_revision', {
      pluginId: plugin.id,
      sourceDigest: plugin.sourceDigest,
      revisionDigest: plugin.revisionDigest,
      enabled: true,
      requestDirectoryAccess: true,
    });
  });

  it('requests directory access for an explicit user enable without changing the persisted identity', async () => {
    const plugin = { ...createInstalledPluginFixture('explicit-enable'), enabled: false };
    const { slice, getState } = createSlice([plugin]);

    await slice.setPluginEnabled(plugin.id, true);

    expect(nativeMocks.invoke).toHaveBeenCalledExactlyOnceWith('activate_plugin_revision', {
      pluginId: plugin.id,
      sourceDigest: plugin.sourceDigest,
      revisionDigest: plugin.revisionDigest,
      enabled: true,
      requestDirectoryAccess: true,
    });
    expect(dbMocks.savePluginToDb).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: plugin.id,
      sourceDigest: plugin.sourceDigest,
      revisionDigest: plugin.revisionDigest,
      enabled: true,
    }));
    expect(getState().installedPlugins[0]).toMatchObject({
      id: plugin.id,
      sourceDigest: plugin.sourceDigest,
      revisionDigest: plugin.revisionDigest,
      enabled: true,
    });
  });

  it.each([['sourceDigest', '插件源码摘要缺失'], ['revisionDigest', '插件 revision 摘要缺失']] as const)(
    'keeps a plugin disabled when its persisted %s is missing', async (field, message) => {
    const plugin = {
      ...createInstalledPluginFixture('missing-digest'),
      enabled: false,
      [field]: undefined,
    } as InstalledPlugin;
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.setPluginEnabled(plugin.id, true)).rejects.toThrow(message);

    expect(getState().installedPlugins).toEqual([plugin]);
    expect(nativeMocks.invoke).not.toHaveBeenCalled();
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
  });

  it('disables Store state and clears grants while IndexedDB persistence is still pending', async () => {
    const plugin = createInstalledPluginFixture('deferred-disable');
    const databaseWrite = createDeferred<void>();
    const grantedPluginIds = new Set([plugin.id]);
    nativeMocks.invoke.mockResolvedValue(null);
    dbMocks.savePluginToDb.mockReturnValue(databaseWrite.promise);
    resourceMocks.clearPluginResources.mockImplementation((pluginId: string) => {
      grantedPluginIds.delete(pluginId);
    });
    const { slice, getState } = createSlice([plugin]);

    const disable = slice.setPluginEnabled(plugin.id, false);
    await vi.waitFor(() => expect(dbMocks.savePluginToDb).toHaveBeenCalledWith(
      expect.objectContaining({ id: plugin.id, enabled: false }),
    ));

    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(plugin.id);
    expect(grantedPluginIds.has(plugin.id)).toBe(false);

    databaseWrite.resolve(undefined);
    await disable;
  });

  it('disables Store state and clears grants before the native disable responds', async () => {
    const plugin = createInstalledPluginFixture('deferred-native-disable');
    const nativeDisable = createDeferred<void>();
    const grantedPluginIds = new Set([plugin.id]);
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'set_plugin_registration_enabled' && args.enabled === false) {
        return nativeDisable.promise;
      }
      return null;
    });
    resourceMocks.clearPluginResources.mockImplementation((pluginId: string) => {
      grantedPluginIds.delete(pluginId);
    });
    const { slice, getState } = createSlice([plugin]);

    const disable = slice.setPluginEnabled(plugin.id, false);
    await vi.waitFor(() => expect(nativeMocks.invoke).toHaveBeenCalledWith(
      'set_plugin_registration_enabled',
      { pluginId: plugin.id, enabled: false },
    ));

    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(grantedPluginIds.has(plugin.id)).toBe(false);
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();

    nativeDisable.resolve(undefined);
    await disable;
  });

  it('keeps Store state disabled when the native disable response is ambiguous', async () => {
    const plugin = createInstalledPluginFixture('failed-native-disable');
    nativeMocks.invoke.mockRejectedValue(new Error('原生停用响应丢失'));
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.setPluginEnabled(plugin.id, false)).rejects.toThrow(
      '插件已在当前会话停用，但原生停用状态未确认',
    );

    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(plugin.id);
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
  });

  it('restores Store state after a failed disable persistence and successful native rollback', async () => {
    const plugin = createInstalledPluginFixture('disable-db-failure');
    nativeMocks.invoke.mockResolvedValue(null);
    dbMocks.savePluginToDb.mockRejectedValue(new Error('IndexedDB save failed'));
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.setPluginEnabled(plugin.id, false)).rejects.toThrow('IndexedDB save failed');

    expect(nativeMocks.invoke.mock.calls).toEqual([
      ['set_plugin_registration_enabled', { pluginId: plugin.id, enabled: false }],
      ['set_plugin_registration_enabled', { pluginId: plugin.id, enabled: true }],
    ]);
    expect(getState().installedPlugins).toEqual([plugin]);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledTimes(1);
  });

  it('keeps Store state disabled when persistence and native rollback both fail', async () => {
    const plugin = createInstalledPluginFixture('disable-rollback-failure');
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'set_plugin_registration_enabled' && args.enabled === true) {
        throw new Error('原生回滚失败');
      }
      return null;
    });
    dbMocks.savePluginToDb.mockRejectedValue(new Error('IndexedDB save failed'));
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.setPluginEnabled(plugin.id, false)).rejects.toThrow(
      'IndexedDB save failed；恢复原生插件启停状态失败：原生回滚失败',
    );

    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledTimes(1);
  });

  it('fails closed for persisted plugins without a complete native revision identity', async () => {
    const incomplete = {
      id: 'incomplete',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      source: 'definePlugin({ tools: {} });',
      manifest: {
        apiVersion: 1,
        id: 'incomplete',
        name: '不完整插件记录',
        version: '1.0.0',
        category: 'utility',
        entry: 'main.js',
        permissions: ['node.write'],
        contributes: { nodeTools: [] },
      },
    } as unknown as InstalledPlugin;
    dbMocks.getAllPlugins.mockResolvedValue([incomplete]);
    const { slice, getState } = createSlice();

    await slice.loadPlugins();

    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(nativeMocks.invoke).toHaveBeenCalledWith('set_plugin_registration_enabled', {
      pluginId: 'incomplete',
      enabled: false,
    });
    expect(dbMocks.savePluginToDb).toHaveBeenCalledWith(expect.objectContaining({
      id: 'incomplete',
      enabled: false,
    }));
  });

  it('ensures a digest-bearing registration without resubmitting plugin source', async () => {
    const installed = {
      id: 'registered',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      source: 'definePlugin({ tools: {} });',
      sourceDigest: SOURCE_DIGEST_A,
      revisionDigest: REVISION_DIGEST_A,
      manifest: {
        apiVersion: 1,
        runtime: 'javascript',
        id: 'registered',
        name: '已注册',
        version: '1.0.0',
        category: 'utility',
        entry: 'main.js',
        permissions: ['node.write'],
        contributes: { nodeTools: [] },
      },
    } as InstalledPlugin;
    dbMocks.getAllPlugins.mockResolvedValue([installed]);
    const { slice, getState } = createSlice();

    await slice.loadPlugins();

    expect(getState().installedPlugins).toEqual([installed]);
    expect(nativeMocks.invoke).toHaveBeenCalledTimes(1);
    expect(nativeMocks.invoke).toHaveBeenCalledWith('ensure_plugin_registration', {
      pluginId: installed.id,
      sourceDigest: SOURCE_DIGEST_A,
      revisionDigest: REVISION_DIGEST_A,
      enabled: true,
    });
    expect(nativeMocks.invoke.mock.calls[0][1]).not.toHaveProperty('source');
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
  });

  it('fails closed on ensure errors and continues loading the remaining plugins', async () => {
    const first = {
      id: 'broken',
      sourceDigest: SOURCE_DIGEST_A,
      revisionDigest: REVISION_DIGEST_A,
      source: 'first',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      manifest: {
        apiVersion: 1,
        runtime: 'javascript',
        id: 'broken',
        name: 'A broken',
        version: '1.0.0',
        category: 'utility',
        entry: 'main.js',
        permissions: [],
        contributes: { nodeTools: [] },
      },
    } as InstalledPlugin;
    const second = {
      ...first,
      id: 'healthy',
      sourceDigest: SOURCE_DIGEST_B,
      revisionDigest: REVISION_DIGEST_B,
      source: 'second',
      manifest: { ...first.manifest, id: 'healthy', name: 'B healthy' },
    } as InstalledPlugin;
    dbMocks.getAllPlugins.mockResolvedValue([first, second]);
    nativeMocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'ensure_plugin_registration' && args.pluginId === first.id) {
        throw new Error('注册丢失');
      }
      return null;
    });
    const { slice, getState } = createSlice();

    await slice.loadPlugins();

    expect(getState().installedPlugins.map(({ id, enabled }) => ({ id, enabled }))).toEqual([
      { id: 'broken', enabled: false },
      { id: 'healthy', enabled: true },
    ]);
    expect(dbMocks.savePluginToDb).toHaveBeenCalledWith(expect.objectContaining({
      id: 'broken',
      enabled: false,
    }));
    expect(nativeMocks.invoke.mock.calls.some(([command]) => command === 'stage_plugin_revision')).toBe(false);
    expect(nativeMocks.invoke).toHaveBeenCalledWith('ensure_plugin_registration', {
      pluginId: second.id,
      sourceDigest: SOURCE_DIGEST_B,
      revisionDigest: REVISION_DIGEST_B,
      enabled: true,
    });
  });

  it('exposes registry repair when loading detects corrupt native trust data', async () => {
    const installed = createInstalledPluginFixture('corrupt-registry-plugin');
    dbMocks.getAllPlugins.mockResolvedValue([installed]);
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'ensure_plugin_registration') {
        throw new Error('插件信任注册表损坏');
      }
      return null;
    });
    const { slice, getState } = createSlice();

    await slice.loadPlugins();

    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(getState().pluginRegistryRepairRequired).toBe(true);
  });

  it('activates the persisted digest when re-enabling after an ensure mismatch', async () => {
    const persisted = {
      ...createInstalledPluginFixture('com.example.python-tool'),
      source: pythonSource,
      sourceDigest: SOURCE_DIGEST_B,
      revisionDigest: REVISION_DIGEST_B,
      manifest: JSON.parse(pythonManifestText),
    } as InstalledPlugin;
    dbMocks.getAllPlugins.mockResolvedValue([persisted]);
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'ensure_plugin_registration') throw new Error('native active A, staged B');
      return null;
    });
    const { slice, getState } = createSlice();

    await slice.loadPlugins();
    expect(getState().installedPlugins[0]).toMatchObject({
      id: persisted.id,
      sourceDigest: SOURCE_DIGEST_B,
      enabled: false,
    });

    vi.clearAllMocks();
    dbMocks.savePluginToDb.mockResolvedValue(undefined);
    await slice.setPluginEnabled(persisted.id, true, { trustedPythonConfirmed: true });

    expect(nativeMocks.invoke).toHaveBeenCalledWith('activate_plugin_revision', {
      pluginId: persisted.id,
      sourceDigest: SOURCE_DIGEST_B,
      revisionDigest: REVISION_DIGEST_B,
      enabled: true,
      requestDirectoryAccess: true,
    });
    expect(nativeMocks.invoke).not.toHaveBeenCalledWith(
      'set_plugin_registration_enabled',
      expect.objectContaining({ enabled: true }),
    );
    expect(getState().installedPlugins[0]).toMatchObject({
      sourceDigest: SOURCE_DIGEST_B,
      enabled: true,
    });
  });

  it('removes the native registration and clears runtime state before deleting IndexedDB', async () => {
    const events: string[] = [];
    nativeMocks.invoke.mockImplementation(async (command: string) => { events.push(command); return null; });
    dbMocks.deletePluginFromDb.mockImplementation(async () => { events.push('db.delete'); });
    resourceMocks.clearPluginResources.mockImplementation(() => { events.push('grants.clear'); });
    const { slice, getState } = createSlice([{
      id: 'remove-me',
      sourceDigest: SOURCE_DIGEST_A,
      revisionDigest: REVISION_DIGEST_A,
      source: 'source',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      manifest: {
        apiVersion: 1,
        runtime: 'javascript',
        id: 'remove-me',
        name: '删除测试',
        version: '1.0.0',
        category: 'utility',
        entry: 'main.js',
        permissions: [],
        contributes: { nodeTools: [] },
      },
    } as InstalledPlugin]);

    await slice.deletePlugin('remove-me');

    expect(events).toEqual(['grants.clear', 'remove_plugin_registration', 'db.delete']);
    expect(getState().installedPlugins).toHaveLength(0);
  });

  it('fails closed in Store and clears grants before the native remove responds', async () => {
    const plugin = createInstalledPluginFixture('deferred-native-remove');
    const nativeRemoval = createDeferred<void>();
    const grantedPluginIds = new Set([plugin.id]);
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'remove_plugin_registration') return nativeRemoval.promise;
      return null;
    });
    resourceMocks.clearPluginResources.mockImplementation((pluginId: string) => {
      grantedPluginIds.delete(pluginId);
    });
    const { slice, getState } = createSlice([plugin]);

    const deletion = slice.deletePlugin(plugin.id);
    await vi.waitFor(() => expect(nativeMocks.invoke).toHaveBeenCalledWith(
      'remove_plugin_registration',
      { pluginId: plugin.id },
    ));

    expect(getState().installedPlugins).toEqual([{ ...plugin, enabled: false }]);
    expect(grantedPluginIds.has(plugin.id)).toBe(false);
    expect(dbMocks.deletePluginFromDb).not.toHaveBeenCalled();

    nativeRemoval.resolve(undefined);
    await deletion;
  });

  it('keeps the plugin disabled and persisted when native removal fails ambiguously', async () => {
    const plugin = createInstalledPluginFixture('failed-native-remove');
    nativeMocks.invoke.mockRejectedValue(new Error('原生删除响应丢失'));
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.deletePlugin(plugin.id)).rejects.toThrow(
      '插件卸载失败，原生注册删除状态未确认',
    );

    expect(getState().installedPlugins).toEqual([{ ...plugin, enabled: false }]);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(plugin.id);
    expect(dbMocks.deletePluginFromDb).not.toHaveBeenCalled();
    expect(dbMocks.savePluginToDb).toHaveBeenCalledWith({ ...plugin, enabled: false });
  });

  it('clears grants and removes memory state while IndexedDB deletion is still pending', async () => {
    const plugin = createInstalledPluginFixture('remove-with-db-failure');
    const grantedPluginIds = new Set([plugin.id]);
    const databaseDeletion = createDeferred<void>();
    nativeMocks.invoke.mockResolvedValue(null);
    dbMocks.deletePluginFromDb.mockReturnValue(databaseDeletion.promise);
    resourceMocks.clearPluginResources.mockImplementation((pluginId: string) => {
      grantedPluginIds.delete(pluginId);
    });
    const { slice, getState } = createSlice([plugin]);

    const deletion = slice.deletePlugin(plugin.id);
    await vi.waitFor(() => expect(dbMocks.deletePluginFromDb).toHaveBeenCalledWith(plugin.id));
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(plugin.id);
    expect(grantedPluginIds.has(plugin.id)).toBe(false);
    expect(getState().installedPlugins).toEqual([{ ...plugin, enabled: false }]);

    databaseDeletion.reject(new Error('IndexedDB delete failed'));
    await expect(deletion).rejects.toThrow(
      '插件原生注册已移除，但删除安装记录失败',
    );
    expect(nativeMocks.invoke).toHaveBeenCalledWith('remove_plugin_registration', { pluginId: plugin.id });
  });

  it('repairs the native registry and persists every installed plugin as disabled', async () => {
    const first = createInstalledPluginFixture('repair-first');
    const second = createInstalledPluginFixture('repair-second');
    nativeMocks.invoke.mockImplementation(async (command: string) => (
      command === 'repair_plugin_registry' ? true : null
    ));
    const { slice, getState } = createSlice([first, second]);

    await slice.repairPluginRegistry();

    expect(nativeMocks.invoke).toHaveBeenCalledWith('repair_plugin_registry');
    expect(getState().installedPlugins).toEqual([
      expect.objectContaining({ id: first.id, enabled: false }),
      expect.objectContaining({ id: second.id, enabled: false }),
    ]);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(first.id);
    expect(resourceMocks.clearPluginResources).toHaveBeenCalledWith(second.id);
    expect(dbMocks.savePluginToDb).toHaveBeenCalledTimes(2);
    expect(getState().pluginRegistryRepairRequired).toBe(false);
  });

  it('queues toggle and delete mutations for the same plugin id', async () => {
    const plugin = createInstalledPluginFixture('toggle-then-delete');
    const toggleNativeCall = createDeferred<void>();
    const events: string[] = [];
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      events.push(command);
      if (command === 'set_plugin_registration_enabled') await toggleNativeCall.promise;
      return null;
    });
    dbMocks.savePluginToDb.mockImplementation(async () => { events.push('db.save'); });
    dbMocks.deletePluginFromDb.mockImplementation(async () => { events.push('db.delete'); });
    resourceMocks.clearPluginResources.mockImplementation(() => { events.push('grants.clear'); });
    const { slice, getState } = createSlice([plugin]);

    const toggle = slice.setPluginEnabled(plugin.id, false);
    await vi.waitFor(() => expect(events).toEqual([
      'grants.clear',
      'set_plugin_registration_enabled',
    ]));
    const deletion = slice.deletePlugin(plugin.id);
    await Promise.resolve();
    expect(events).toEqual(['grants.clear', 'set_plugin_registration_enabled']);

    toggleNativeCall.resolve(undefined);
    await Promise.all([toggle, deletion]);

    expect(events).toEqual([
      'grants.clear',
      'set_plugin_registration_enabled',
      'db.save',
      'grants.clear',
      'remove_plugin_registration',
      'db.delete',
    ]);
    expect(getState().installedPlugins).toHaveLength(0);
  });
});

describe('插件注册表损坏的修复入口', () => {
  it.each([
    '插件信任注册表损坏',
    '插件信任注册表及备份均损坏',
  ])('exposes repair after a first install fails with %s', async (message) => {
    // Tauri invoke 的原生错误可能直接是字符串；暂存与回滚均读取同一个注册表。
    nativeMocks.invoke.mockRejectedValue(message);
    const { slice, getState } = createSlice();

    await expect(slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
    })).rejects.toThrow(`${message}；恢复原生插件注册失败：${message}`);

    expect(getState().pluginRegistryRepairRequired).toBe(true);
    expect(getState().installedPlugins).toEqual([]);
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
    expect(nativeMocks.invoke).not.toHaveBeenCalledWith('repair_plugin_registry');
  });

  it.each(['activation', 'rollback'])('exposes repair when update %s detects corruption', async (phase) => {
    const previous = {
      ...createInstalledPluginFixture('com.example.python-tool'),
      manifest: JSON.parse(pythonManifestText),
      source: pythonSource,
    } as InstalledPlugin;
    if (phase === 'rollback') {
      dbMocks.savePluginToDb.mockRejectedValueOnce(new Error('IndexedDB save failed'));
    }
    nativeMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'stage_plugin_revision') {
        return { pluginId: previous.id, sourceDigest: SOURCE_DIGEST_B, revisionDigest: REVISION_DIGEST_B };
      }
      throw new Error(phase === 'activation' ? '插件信任注册表损坏' : '插件信任注册表及备份均损坏');
    });
    const { slice, getState } = createSlice([previous]);

    await expect(slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
    })).rejects.toThrow('恢复原生插件注册失败');

    expect(getState().pluginRegistryRepairRequired).toBe(true);
    expect(getState().installedPlugins[0].sourceDigest).toBe(SOURCE_DIGEST_A);
    expect(dbMocks.savePluginToDb).toHaveBeenLastCalledWith(previous);
    expect(nativeMocks.invoke).not.toHaveBeenCalledWith('repair_plugin_registry');
  });

  it.each([true, false])('exposes repair when changing enabled to %s detects corruption', async (enabled) => {
    const plugin = { ...createInstalledPluginFixture('corrupt-toggle'), enabled: !enabled };
    nativeMocks.invoke.mockRejectedValue(new Error('插件信任注册表损坏'));
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.setPluginEnabled(plugin.id, enabled)).rejects.toThrow('插件信任注册表损坏');

    expect(getState().pluginRegistryRepairRequired).toBe(true);
    expect(getState().installedPlugins[0].enabled).toBe(false);
    expect(dbMocks.savePluginToDb).not.toHaveBeenCalled();
  });

  it('exposes repair when rolling back a toggle detects corruption', async () => {
    const plugin = createInstalledPluginFixture('corrupt-toggle-rollback');
    nativeMocks.invoke.mockResolvedValueOnce(null).mockRejectedValueOnce('插件信任注册表损坏');
    dbMocks.savePluginToDb.mockRejectedValueOnce(new Error('IndexedDB save failed'));
    const { slice, getState } = createSlice([plugin]);

    await expect(slice.setPluginEnabled(plugin.id, false)).rejects.toThrow(
      'IndexedDB save failed；恢复原生插件启停状态失败：插件信任注册表损坏',
    );

    expect(getState().pluginRegistryRepairRequired).toBe(true);
    expect(getState().installedPlugins[0].enabled).toBe(false);
  });

  it.each(['无法读取插件信任注册表', '插件信任注册表路径不安全', '用户已取消插件原生高风险授权'])(
    'does not expose repair for ordinary install or toggle errors: %s', async (message) => {
      nativeMocks.invoke.mockRejectedValue(message);
      const plugin = { ...createInstalledPluginFixture('ordinary-error'), enabled: false };
      const { slice, getState } = createSlice([plugin]);

      await expect(slice.installPluginBundle(pythonManifestText, pythonSource, {
        trustedPythonConfirmed: true,
      })).rejects.toThrow(message);
      await expect(slice.setPluginEnabled(plugin.id, true)).rejects.toBe(message);

      expect(getState().pluginRegistryRepairRequired).toBe(false);
      expect(getState().installedPlugins).toEqual([plugin]);
    },
  );

  it('keeps repair available after cancellation and allows installation after confirmed repair', async () => {
    nativeMocks.invoke.mockRejectedValue('插件信任注册表损坏');
    const { slice, getState } = createSlice();
    await expect(slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
    })).rejects.toThrow('插件信任注册表损坏');

    nativeMocks.invoke.mockRejectedValueOnce('用户已取消插件信任注册表修复');
    await expect(slice.repairPluginRegistry()).rejects.toBe('用户已取消插件信任注册表修复');
    expect(getState().pluginRegistryRepairRequired).toBe(true);

    nativeMocks.invoke.mockResolvedValueOnce(true);
    await slice.repairPluginRegistry();
    expect(getState().pluginRegistryRepairRequired).toBe(false);

    mockNativeSuccess();
    await slice.installPluginBundle(pythonManifestText, pythonSource, {
      trustedPythonConfirmed: true,
    });
    expect(getState().installedPlugins).toHaveLength(1);
    expect(getState().installedPlugins[0].enabled).toBe(true);
  });
});
