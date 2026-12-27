/**
 * apiKeyDeletionPersistence — 回归测试：连接卡片快捷切换站点。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { createHash } from 'node:crypto';
import type { AppState } from '../../src/store/useAppStore';


type Element = { props: Record<string, unknown> };
const driver = vi.hoisted(() => ({
  slots: [] as unknown[], cursor: 0, state: () => ({} as AppState),
  patch: (_partial: Partial<AppState>) => {},
  listProjects: vi.fn(), loadProject: vi.fn(), saveProject: vi.fn(),
  saveCurrentProject: vi.fn(), toast: vi.fn(),
  native: false, secrets: new Map<string, string>(), invoke: vi.fn(),
  failSecretWriteFor: null as string | null,
  exportJson: vi.fn(), readJson: vi.fn(),
}));
// 执行真实按钮事件和 Store / IndexedDB；不挂载余额查询及其他窗口副作用。
vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  useState: <T,>(initial: T | (() => T)) => {
    const index = driver.cursor++;
    if (!(index in driver.slots)) driver.slots[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [driver.slots[index], (next: T | ((old: T) => T)) => {
      driver.slots[index] = typeof next === 'function' ? (next as (old: T) => T)(driver.slots[index] as T) : next;
    }];
  },
  useRef: <T,>(initial: T) => {
    const index = driver.cursor++;
    driver.slots[index] ??= { current: initial };
    return driver.slots[index];
  },
  useEffect: () => {}, useMemo: <T,>(fn: () => T) => fn(), useCallback: <T,>(fn: T) => fn,
  useSyncExternalStore: <T,>(_subscribe: unknown, snapshot: () => T) => snapshot(),
}));
vi.mock('zustand/react/shallow', () => ({ useShallow: <T,>(selector: T) => selector }));
// 本用例按中文原文定位按钮与提示（data-tooltip / aria-label / toast 文案）。
// 直接返回 key，避免运行环境的系统语言不同导致文案被翻译后找不到元素。
vi.mock('../../src/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/i18n')>()),
  useT: () => (text: string, params?: Record<string, string | number>) => Object.entries(params || {})
    .reduce((value, [key, replacement]) => value.replaceAll(`{${key}}`, String(replacement)), text),
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign(<T,>(selector: (state: AppState) => T) => selector(driver.state()), { getState: () => driver.state() }),
}));
vi.mock('@iconify/react', () => ({ Icon: 'icon' }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: driver.invoke,
}));
vi.mock('../../src/components/shared/AnimatedButton', () => ({ default: 'button' }));
vi.mock('../../src/components/shared/ProviderBadge', () => ({ default: 'badge' }));
vi.mock('../../src/components/settings/ProviderConnectionDialog', () => ({ default: 'dialog' }));
vi.mock('../../src/components/settings/DreaminaLoginModal', () => ({ default: 'dreamina' }));
vi.mock('../../src/services/ai/modelCatalog', () => ({ defaultModelGroups: [] }));
vi.mock('../../src/services/workflowApi/workflowApiConfig', () => ({ saveWorkflowApiDrafts: vi.fn() }));
vi.mock('../../src/services/fs/core', () => ({
  isTauriEnv: () => driver.native, getProjectDataDir: async () => null,
  joinPath: (...parts: string[]) => parts.join('/'),
}));
vi.mock('../../src/services/projectModelRouter', () => ({
  listProjectCatalog: async () => ((await driver.listProjects()) ?? []).map((item: { id: string }) => ({
    dataModel: 'native' as const,
    project: { id: item.id, name: item.id, kind: 'standalone' as const, createdAt: 1, updatedAt: 1, epoch: 1,
      storageRootRef: `r2-${item.id}`, storageBindings: [] },
    episodes: [], episodeIds: [], canvasIds: [item.id],
  })),
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/nativeProjectRepository')>(),
  readNativeProjectCapture: async (projectId: string) => {
    const loaded = await driver.loadProject(projectId);
    if (!loaded) return null;
    const project = { id: projectId, name: projectId, kind: 'standalone' as const, createdAt: 1, updatedAt: 1, epoch: 1,
      storageRootRef: `r2-${projectId}`, storageBindings: [] };
    const canvas = { id: projectId, projectId, episodeId: null, storageRootRef: `r2-${projectId}`,
      nodes: loaded.nodes ?? [], edges: [], groups: [], epoch: 1, revision: 0, revisionScope: 'project' as const };
    return { aggregate: { project, content: { projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
      canvas, canvases: [canvas], episodes: [], episodeContents: [] }, changeRevision: 0, exchange: null, includesHistory: false };
  },
  saveNativeProjectView: async (input: { projectId: string; document: { nodes: unknown[] } }) => {
    await driver.saveProject({ id: input.projectId, nodes: input.document.nodes });
    return { canvas: { id: input.projectId, revision: 1 }, content: null, episodeContent: null, changeRevision: 1 };
  },
}));
vi.mock('../../src/services/fileService', async () => ({
  ...await vi.importActual<typeof import('../../src/services/storageService')>('../../src/services/storageService'),
  loadProjectsList: driver.listProjects, loadProjectData: driver.loadProject,
  saveProject: driver.saveProject, setBaseDataDir: vi.fn(), syncAuthorizedDirectories: async () => {},
  exportJsonTextFile: driver.exportJson, readJsonTextFile: driver.readJson,
  JsonFileTransferError: (await vi.importActual<typeof import('../../src/services/fs/jsonFileTransfer')>('../../src/services/fs/jsonFileTransfer')).JsonFileTransferError,
}));

import ApiKeySettings from '../../src/components/settings/ApiKeySettings';
import { createConfigSlice } from '../../src/store/store.config';
import { loadConfigFromDb, saveConfigToDb } from '../../src/services/indexedDbService';
import { areSettingsMutationsFrozen, prepareSettingsClose, resumeSettingsPersistence } from '../../src/services/configPersistenceQueue';
import { serializeConnection } from '../../src/services/ai/providerConnectionTransfer';
import { JsonFileTransferError } from '../../src/services/fs/jsonFileTransfer';
import type { RunningHubSiteKeyDrafts } from '../../src/types/runninghub';
import { runningHubConnection } from '../../src/services/workflowExecutionService';

function configStore() {
  return createStore<AppState>()((set, get, api) => ({
    ...createConfigSlice(set, get, api), showToast: driver.toast,
    nodes: [], projects: [], workflows: [], currentProjectId: null,
    pendingApiKeyConnectionId: null, setPendingApiKeyConnectionId: vi.fn(),
    commitToHistory: vi.fn(), saveCurrentProjectSilent: driver.saveCurrentProject,
  } as unknown as AppState));
}

function find(root: unknown, predicate: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(root)) return root.map((child) => find(child, predicate)).find(Boolean);
  if (!root || typeof root !== 'object' || !('props' in root)) return undefined;
  const element = root as Element;
  return predicate(element) ? element : find(element.props.children, predicate);
}

function render() {
  driver.cursor = 0;
  return ApiKeySettings({ onClose: vi.fn() });
}

function findAll(root: unknown, predicate: (element: Element) => boolean): Element[] {
  if (Array.isArray(root)) return root.flatMap((child) => findAll(child, predicate));
  if (!root || typeof root !== 'object' || !('props' in root)) return [];
  const element = root as Element;
  return [...(predicate(element) ? [element] : []), ...findAll(element.props.children, predicate)];
}

function addCccGroups() {
  driver.state().saveProviderConfig('cccapi-free', { name: 'CCC API · CCC生图白嫖', catalogId: 'cccapi', cccGroup: 'CCC生图白嫖', apiKey: '',
    selectedModels: [{ id: 'gpt-image-2', name: 'GPT Image 2', category: 'image', provider: 'cccapi-free' }],
  });
  driver.state().saveProviderConfig('cccapi-pro', { name: 'CCC API · GPT-特价Pro', catalogId: 'cccapi', cccGroup: 'GPT-特价Pro', apiKey: 'pro-fixture',
    selectedModels: [{ id: 'gpt-5.6-sol', name: 'GPT', category: 'text', provider: 'cccapi-pro' }],
  });
}

async function clickDelete() {
  const remove = find(render(), (element) => element.props['data-tooltip'] === '删除连接');
  expect(remove).toBeDefined();
  (remove!.props.onClick as () => void)();
  const confirm = find(render(), (element) => element.props['aria-label'] === '确认删除');
  expect(confirm).toBeDefined();
  (confirm!.props.onClick as () => void)();
  await vi.waitFor(() => expect(driver.toast).toHaveBeenCalled());
}

beforeEach(async () => {
  driver.slots = [];
  driver.native = false; driver.secrets.clear();
  driver.failSecretWriteFor = null;
  driver.invoke.mockReset().mockImplementation(async (command: string, args: { key: string; value?: string; fingerprintOnly?: boolean; expected?: { fingerprint?: string } }) => {
    if (command === 'secret_store_available') return true;
    const current = driver.secrets.get(args.key) ?? null;
    const fingerprint = current === null ? null : createHash('sha256').update(current).digest('hex');
    if (command === 'secret_get') return args.fingerprintOnly ? fingerprint : current;
    if (command === 'secret_set') {
      if (args.key === driver.failSecretWriteFor) throw { code: 'unavailable' };
      driver.secrets.set(args.key, args.value!);
      return;
    }
    if (command === 'secret_delete') {
      if (current !== null && args.expected?.fingerprint && args.expected.fingerprint !== fingerprint) throw { code: 'conflict' };
      driver.secrets.delete(args.key); return;
    }
    throw new Error('测试未声明的原生命令');
  });
  driver.listProjects.mockReset().mockResolvedValue([]);
  driver.loadProject.mockReset().mockResolvedValue(null);
  driver.saveProject.mockReset().mockResolvedValue('project');
  driver.saveCurrentProject.mockReset().mockResolvedValue('current');
  driver.toast.mockReset();
  driver.exportJson.mockReset().mockResolvedValue(true);
  driver.readJson.mockReset();
  vi.stubGlobal('window', {});
  await saveConfigToDb({
    providers: {
      'custom-1': { name: '待删除连接', apiKey: '', catalogId: 'custom-openai', baseUrl: 'https://example.test/v1' },
      'custom-2': { name: '保留连接', apiKey: '', catalogId: 'custom-openai', baseUrl: 'https://other.test/v1' },
    },
    generalModels: [
      { id: 'removed-model', name: '待删除模型', modelId: 'model-a', category: 'text', providerConfigId: 'custom-1' },
      { id: 'kept-model', name: '保留模型', modelId: 'model-b', category: 'text', providerConfigId: 'custom-2' },
    ],
  });
  const store = configStore();
  await store.getState().loadConfig();
  driver.state = store.getState;
  driver.patch = store.setState;
  driver.toast.mockClear();
});

describe('连接卡片快捷切换站点', () => {
  function siteButton(provider: string, site: string) {
    return find(render(), (element) => element.props['aria-label'] === `${provider} · ${site}`)!;
  }

  function addToapis() {
    driver.state().saveProviderConfig('toapis', { name: 'ToAPIs', catalogId: 'toapis', apiKey: 'shared-fixture',
      baseUrl: 'https://toapis.cn/v1', selectedModels: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1',
        category: 'text', provider: 'toapis', executionProfile: { preset: 'openai-chat' } }],
    });
  }

  it('ToAPIs 往返切换后保持共享 Key、模型身份和协议，重启恢复所选站点', async () => {
    driver.native = true;
    addToapis();
    const originalModel = driver.state().config.generalModels!.find((model) => model.providerConfigId === 'toapis');
    expect(siteButton('ToAPIs', '国内站（toapis.cn）').props['aria-pressed']).toBe(true);
    for (const [label, baseUrl] of [
      ['国际站（toapis.com）', 'https://toapis.com/v1'],
      ['国内站（toapis.cn）', 'https://toapis.cn/v1'],
    ]) {
      await (siteButton('ToAPIs', label).props.onClick as () => Promise<void>)();
      expect(siteButton('ToAPIs', label).props['aria-pressed']).toBe(true);
      expect(driver.state().config.providers.toapis).toMatchObject({ apiKey: 'shared-fixture', baseUrl });
      expect(driver.state().config.generalModels!.find((model) => model.providerConfigId === 'toapis')).toEqual(originalModel);
      const fresh = configStore();
      await fresh.getState().loadConfig();
      expect(fresh.getState().config.providers.toapis).toMatchObject({ apiKey: 'shared-fixture', baseUrl });
      expect(JSON.stringify(await loadConfigFromDb())).not.toContain('shared-fixture');
    }
    expect(find(render(), (element) => 'onSave' in element.props)!.props.isOpen).toBe(false);
  });

  it.each(['', 'cn-model-fixture'])('RunningHub 从旧入口切换时保留各站独立凭据，原模型 Key=%s', async (modelKey) => {
    driver.native = true;
    if (modelKey) driver.state().saveProviderConfig('runninghub-model', { name: 'RunningHub', catalogId: 'runninghub-model',
      apiKey: modelKey, baseUrl: 'https://www.runninghub.cn/openapi/v2' });
    // 无模型连接时使用设置页既有的“仅工作流”卡片。
    driver.state().saveProviderConfig('runninghub', { name: 'RunningHub 工作流', apiKey: 'cn-workflow-fixture',
      baseUrl: 'https://www.runninghub.cn/openapi/v2' });
    await driver.state().saveConfig({ silent: true });
    await (siteButton('RunningHub', '国际站（runninghub.ai）').props.onClick as () => Promise<void>)();
    expect(driver.state().config.providers['runninghub-model']).toMatchObject({ apiKey: '', baseUrl: 'https://www.runninghub.ai/openapi/v2' });
    expect(driver.state().config.providers.runninghub).toMatchObject({ apiKey: '', baseUrl: 'https://www.runninghub.ai/openapi/v2' });
    expect(siteButton('RunningHub', '国内站（runninghub.cn）')).toBeDefined();
    expect(siteButton('RunningHub', '国际站（runninghub.ai）').props['aria-pressed']).toBe(true);
    expect(find(render(), (element) => element.props.children === '0/2 密钥已配置')).toBeDefined();
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers['runninghub-model'].apiKey).toBe('');
    expect(fresh.getState().config.providers.runninghub.apiKey).toBe('');
    await (siteButton('RunningHub', '国内站（runninghub.cn）').props.onClick as () => Promise<void>)();
    expect(driver.state().config.providers['runninghub-model'].apiKey).toBe(modelKey);
    expect(runningHubConnection(driver.state().config.providers, 'runninghub').apiKey).toBe('cn-workflow-fixture');
    expect(siteButton('RunningHub', '国内站（runninghub.cn）').props['aria-pressed']).toBe(true);
    expect(JSON.stringify(await loadConfigFromDb())).not.toContain('cn-workflow-fixture');
  });

  it('保存失败保留待保存站点和 Key，解除按钮锁定后可重试保存', async () => {
    driver.native = true;
    addToapis();
    await driver.state().saveConfig({ silent: true });
    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = originalPut.call(this, value, key);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    driver.toast.mockClear();
    await (siteButton('ToAPIs', '国际站（toapis.com）').props.onClick as () => Promise<void>)();
    expect(driver.state()).toMatchObject({ configDirty: true, configSaveStatus: 'error' });
    expect(driver.state().config.providers.toapis).toMatchObject({ apiKey: 'shared-fixture', baseUrl: 'https://toapis.com/v1' });
    expect(driver.toast).toHaveBeenCalledWith(expect.any(String), 'error');
    expect(siteButton('ToAPIs', '国内站（toapis.cn）').props.disabled).toBe(false);
    expect(await loadConfigFromDb()).toMatchObject({ providers: { toapis: { baseUrl: 'https://toapis.cn/v1' } } });
    await driver.state().saveConfig({ silent: true });
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers.toapis).toMatchObject({ apiKey: 'shared-fixture', baseUrl: 'https://toapis.com/v1' });
  });
});

describe('API Key 连接删除持久化', () => {
  it.each(['', 'model-fixture'])('RunningHub 保存工作流密钥时保留国际站点，模型 Key=%s', async (modelKey) => {
    driver.native = true;
    const dialog = find(render(), (element) => typeof element.props.onSave === 'function' && 'runninghubWorkflowApiKey' in element.props);
    expect(dialog).toBeDefined();
    await (dialog!.props.onSave as (id: string, config: AppState['config']['providers'][string], related: { runninghubSiteKeys: RunningHubSiteKeyDrafts }) => Promise<void>)(
      'runninghub-model',
      { name: 'RunningHub', catalogId: 'runninghub-model', apiKey: modelKey, baseUrl: 'https://www.runninghub.ai/openapi/v2' },
      { runninghubSiteKeys: { cn: { modelKey: 'cn-model-fixture', workflowKey: 'cn-workflow-fixture' }, ai: { modelKey, workflowKey: 'workflow-fixture' } } },
    );
    const saved = await loadConfigFromDb();
    expect(saved).toMatchObject({ providers: {
      runninghub: { baseUrl: 'https://www.runninghub.ai/openapi/v2' },
      'runninghub-model': { baseUrl: 'https://www.runninghub.ai/openapi/v2' },
    } });
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers.runninghub.baseUrl).toBe('https://www.runninghub.ai/openapi/v2');
    expect(runningHubConnection(fresh.getState().config.providers, 'runninghub').apiKey).toBe('workflow-fixture');
    if (modelKey) expect(runningHubConnection(fresh.getState().config.providers, 'runninghub-model').apiKey).toBe(modelKey);
    else expect(() => runningHubConnection(fresh.getState().config.providers, 'runninghub-model')).toThrow('模型');
    fresh.getState().setProviderConfig('runninghub', { baseUrl: 'https://www.runninghub.cn/openapi/v2' });
    fresh.getState().setProviderConfig('runninghub-model', { baseUrl: 'https://www.runninghub.cn/openapi/v2' });
    expect(runningHubConnection(fresh.getState().config.providers, 'runninghub').apiKey).toBe('cn-workflow-fixture');
    await fresh.getState().saveConfig({ silent: true });
    const restarted = configStore();
    await restarted.getState().loadConfig();
    expect(runningHubConnection(restarted.getState().config.providers, 'runninghub-model').apiKey).toBe('cn-model-fixture');
    expect(JSON.stringify(await loadConfigFromDb())).not.toContain('cn-model-fixture');
  });

  it.each(['正常清理', '项目列表读取失败', '项目内容读取失败', '旧项目保存失败', '当前项目保存失败', '当前项目尚未就绪'])(
    '%s 时删除自定义连接，重新加载不会恢复连接或模型', async (scenario) => {
      if (scenario === '项目列表读取失败') driver.listProjects.mockRejectedValueOnce(new Error('private fixture'));
      if (scenario === '项目内容读取失败') {
        driver.listProjects.mockResolvedValueOnce([{ id: 'other-project' }]);
        driver.loadProject.mockRejectedValueOnce(new Error('private fixture'));
      }
      if (scenario === '旧项目保存失败') {
        driver.listProjects.mockResolvedValue([{ id: 'failed' }, { id: 'saved' }]);
        driver.loadProject.mockImplementation(async (id: string) => ({ id, nodes: [{ data: { model: 'general/removed-model' } }] }));
        driver.saveProject.mockRejectedValueOnce(new Error('private fixture'));
      }
      if (scenario === '当前项目保存失败' || scenario === '当前项目尚未就绪') {
        driver.patch({ currentProjectId: 'current', nodes: [{ id: 'node', type: 'ai-text', position: { x: 0, y: 0 }, data: {
          type: 'ai-text', label: '模型节点', model: 'general/removed-model', provider: 'general',
        } }] });
        if (scenario === '当前项目尚未就绪') driver.saveCurrentProject.mockResolvedValueOnce(undefined);
        else driver.saveCurrentProject.mockRejectedValueOnce(new Error('private fixture'));
      }
      await clickDelete();
      const saved = await loadConfigFromDb();
      expect(saved).not.toHaveProperty('providers.custom-1');
      expect(saved).toHaveProperty('providers.custom-2');
      const fresh = configStore();
      await fresh.getState().loadConfig();
      expect(fresh.getState().config.providers).not.toHaveProperty('custom-1');
      expect(fresh.getState().config.generalModels?.map((model) => model.id)).toEqual(['kept-model']);
      if (scenario === '旧项目保存失败') expect(driver.saveProject).toHaveBeenCalledTimes(2);
      if (scenario !== '正常清理') {
        expect(driver.toast).toHaveBeenCalledWith('连接已删除，但部分项目的模型引用清理失败，请检查相关项目', 'error');
      }
      expect(JSON.stringify(driver.toast.mock.calls)).not.toContain('private fixture');
    },
  );

  it('数据库提交失败时保留待保存删除并报告失败，重试成功后重新加载不会恢复', async () => {
    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = originalPut.call(this, value, key);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    await clickDelete();
    expect(driver.state()).toMatchObject({ configDirty: true, configSaveStatus: 'error' });
    expect(await loadConfigFromDb()).toHaveProperty('providers.custom-1');
    expect(driver.toast).not.toHaveBeenCalledWith('连接已删除', 'success');
    await driver.state().saveConfig();
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers).not.toHaveProperty('custom-1');
    expect(fresh.getState().config.generalModels?.map((model) => model.id)).toEqual(['kept-model']);
  });
});

it('从自定义接口卡片打开独立的新建草稿，取消后保留原连接', () => {
  driver.state().setProviderConfig('custom-1', {
    apiKey: 'copy-key-fixture',
    mergeSystemMessages: true,
    selectedModels: [{ id: 'fixture-model', name: 'Fixture', category: 'text', provider: 'custom-1' }],
  });
  const providers = driver.state().config.providers;
  const source = providers['custom-1'];
  const copyButton = find(render(), (element) => element.props['aria-label'] === '创建副本 · 待删除连接')!;
  (copyButton.props.onClick as () => void)();
  const dialog = () => find(render(), (element) => 'onSaveCccGroups' in element.props)!.props;
  const draft = dialog().initialConfig as typeof source;
  expect(dialog()).toMatchObject({ isOpen: true, connectionId: undefined });
  expect(draft).toMatchObject({ name: '待删除连接 Copy', apiKey: source.apiKey, baseUrl: source.baseUrl });
  expect(draft.mergeSystemMessages).toBe(true);
  expect(draft.selectedModels).toEqual(source.selectedModels);
  expect(draft.selectedModels![0]).not.toBe(source.selectedModels![0]);
  expect(draft).not.toHaveProperty('apiKeyRef');
  (dialog().onClose as () => void)();
  expect(dialog()).toMatchObject({ isOpen: false, initialConfig: undefined });
  expect(driver.state().config.providers).toBe(providers);
});

it('复制旧版模型迁移出的自定义接口时保留实际使用的调用配置', async () => {
  await saveConfigToDb({
    providers: {},
    generalModels: [{
      id: 'legacy-model', name: '旧自定义模型', modelId: 'fixture-model', category: 'text',
      openaiUrl: 'https://legacy.example.test/v1', contextWindow: 32768,
      description: '模型用途', inputModalities: ['text', 'image'],
      executionProfile: { preset: 'openai-responses' },
    }],
  });
  await driver.state().loadConfig();
  const source = driver.state().config.generalModels![0];
  expect(driver.state().config.providers[source.providerConfigId].selectedModels?.[0].executionProfile).toBeUndefined();
  const button = find(render(), (element) => element.props['aria-label'] === '创建副本 · 旧自定义模型')!;
  (button.props.onClick as () => void)();
  const dialog = find(render(), (element) => 'onSaveCccGroups' in element.props)!.props;
  const draft = dialog.initialConfig as AppState['config']['providers'][string];
  expect(draft.selectedModels).toEqual([expect.objectContaining({
    id: 'fixture-model', contextWindow: 32768, description: '模型用途', inputModalities: ['text', 'image'],
    executionProfile: { preset: 'openai-responses' },
  })]);
  expect(draft.selectedModels![0].executionProfile).not.toBe(source.executionProfile);
});

it('退出等待保存期间撤销失败的连接副本，重试仅保存其他设置', async () => {
  driver.native = true;
  const copyId = 'custom-copy-close';
  driver.state().saveProviderConfig(copyId, {
    ...driver.state().config.providers['custom-1'],
    apiKey: 'copy-key-fixture',
    selectedModels: [{ id: 'fixture-model', name: 'Fixture', category: 'text', provider: copyId }],
  });
  driver.state().updateConfig({ language: 'en-US' });
  driver.failSecretWriteFor = `provider/${copyId}`;

  const save = driver.state().saveConfig({ silent: true, rollbackNewProviderId: copyId });
  try {
    const closing = prepareSettingsClose();
    expect(areSettingsMutationsFrozen()).toBe(true);
    await expect(save).rejects.toThrow('设置保存失败');
    expect(await closing).toBe(false);
    expect(driver.state().config.providers[copyId]).toBeUndefined();
    expect(driver.state().config.generalModels?.some((model) => model.providerConfigId === copyId)).toBe(false);

    driver.failSecretWriteFor = null;
    expect(await prepareSettingsClose(true)).toBe(true);
    const saved = await loadConfigFromDb() as AppState['config'];
    expect(saved.language).toBe('en-US');
    expect(saved.providers[copyId]).toBeUndefined();
    expect(driver.secrets.has(`provider/${copyId}`)).toBe(false);
  } finally {
    resumeSettingsPersistence();
  }
});

it('副本保存失败可重试，重载和删除副本均保留原连接凭据', async () => {
  driver.native = true;
  const sourceId = 'custom-1';
  const copyId = 'custom-copy-test';
  const key = 'copy-key-fixture';
  const sourceModel = { id: 'fixture-model', name: 'Fixture', category: 'text' as const, provider: sourceId };
  driver.state().saveProviderConfig(sourceId, {
    ...driver.state().config.providers[sourceId], apiKey: key, selectedModels: [sourceModel],
  });
  await driver.state().saveConfig({ silent: true });
  const originalModels = driver.state().config.generalModels;

  const copyButton = find(render(), (element) => element.props['aria-label'] === '创建副本 · 待删除连接')!;
  (copyButton.props.onClick as () => void)();
  const dialog = () => find(render(), (element) => 'onSaveCccGroups' in element.props)!.props;
  const draft = dialog().initialConfig as AppState['config']['providers'][string];
  const saveCopy = () => (dialog().onSave as (id: string, config: typeof draft) => Promise<void>)(copyId, {
    ...draft, selectedModels: [{ ...sourceModel, provider: copyId }],
  });

  driver.failSecretWriteFor = `provider/${copyId}`;
  const failedSave = saveCopy();
  driver.state().updateConfig({ language: 'en-US' });
  const simultaneousSave = driver.state().saveConfig({ silent: true });
  await expect(failedSave).rejects.toThrow('设置保存失败');
  await expect(simultaneousSave).resolves.toBeUndefined();
  expect(dialog().isOpen).toBe(true);
  expect(driver.state().config.providers[copyId]).toBeUndefined();
  expect(driver.state().config.generalModels).toEqual(originalModels);
  const savedAfterFailure = await loadConfigFromDb() as AppState['config'];
  expect(savedAfterFailure.language).toBe('en-US');
  expect(savedAfterFailure.providers[copyId]).toBeUndefined();

  driver.failSecretWriteFor = null;
  await saveCopy();
  expect(dialog().isOpen).toBe(false);
  const fresh = configStore();
  await fresh.getState().loadConfig();
  const { providers, generalModels } = fresh.getState().config;
  expect(providers[sourceId]).toMatchObject({ apiKey: key, apiKeyRef: `secret:provider/${sourceId}` });
  expect(providers[copyId]).toMatchObject({ name: '待删除连接 Copy', apiKey: key, apiKeyRef: `secret:provider/${copyId}` });
  const sourceModelId = generalModels!.find((model) => model.providerConfigId === sourceId)!.id;
  const copyModel = generalModels!.find((model) => model.providerConfigId === copyId);
  expect(copyModel).toMatchObject({ modelId: sourceModel.id });
  expect(copyModel!.id).not.toBe(sourceModelId);
  expect(JSON.stringify(await loadConfigFromDb())).not.toContain(key);

  const replacement = 'replacement-key-fixture';
  driver.state().setProviderKey(copyId, replacement);
  await driver.state().saveConfig({ silent: true });
  expect(driver.secrets.get(`provider/${copyId}`)).toBe(replacement);
  expect(driver.secrets.get(`provider/${sourceId}`)).toBe(key);

  const copyCard = () => find(render(), (element) => element.props.className === 'provider-connection-card'
    && !!find(element.props.children, (child) => child.props.children === '待删除连接 Copy'))!;
  const deleteButton = find(copyCard(), (element) => element.props['data-tooltip'] === '删除连接')!;
  (deleteButton.props.onClick as () => void)();
  const confirm = find(copyCard(), (element) => element.props['aria-label'] === '确认删除')!;
  driver.toast.mockClear();
  (confirm.props.onClick as () => void)();
  await vi.waitFor(() => expect(driver.toast).toHaveBeenCalledWith('连接已删除', 'success'));
  await fresh.getState().loadConfig();
  expect(fresh.getState().config.providers[copyId]).toBeUndefined();
  expect(fresh.getState().config.providers[sourceId].apiKey).toBe(key);
  expect(fresh.getState().config.generalModels!.find((model) => model.providerConfigId === sourceId)?.id).toBe(sourceModelId);
  expect(driver.secrets.has(`provider/${copyId}`)).toBe(false);
  expect(driver.secrets.get(`provider/${sourceId}`)).toBe(key);
});

describe('自定义连接 JSON 文件入口', () => {
  function importInput() {
    return find(render(), (element) => element.props.type === 'file')!;
  }

  async function chooseFile(file?: File) {
    const target = { files: file ? [file] : [], value: file ? 'config.json' : '' };
    await (importInput().props.onChange as (event: unknown) => Promise<void>)({ currentTarget: target });
    expect(target.value).toBe(''); // 同一文件可重新选择。
  }

  it('自定义连接按钮导出脱敏 JSON，取消或失败不会报成功', async () => {
    driver.state().setProviderConfig('custom-1', { apiKey: 'private-fixture' });
    const exportButton = () => find(render(), (element) => element.props['aria-label'] === '导出 待删除连接 JSON')!;
    expect(exportButton().props['data-tooltip']).toBe('导出 JSON（不含 API Key）');
    (exportButton().props.onClick as () => void)();
    await vi.waitFor(() => expect(driver.toast).toHaveBeenCalledWith('连接配置已导出（不含 API Key）', 'success'));
    expect(driver.exportJson).toHaveBeenCalledWith(expect.any(String), '待删除连接');
    expect(driver.exportJson.mock.calls[0][0]).not.toContain('private-fixture');
    driver.toast.mockClear();
    driver.exportJson.mockResolvedValueOnce(false);
    (exportButton().props.onClick as () => void)();
    await vi.waitFor(() => expect(driver.exportJson).toHaveBeenCalledTimes(2));
    expect(driver.toast).not.toHaveBeenCalled();
    driver.exportJson.mockRejectedValueOnce(new Error('private path fixture'));
    (exportButton().props.onClick as () => void)();
    await vi.waitFor(() => expect(driver.toast).toHaveBeenCalledWith('导出 JSON 文件失败', 'error'));
    expect(JSON.stringify(driver.toast.mock.calls)).not.toContain('private path fixture');
  });

  it('上传文件保留图片参数能力，重写模型身份并持久化，等待补 Key', async () => {
    const capability = { resolutions: ['1K', '2K', '4K'], defaultResolution: '2K', ratios: ['1:1', '16:9'],
      defaultRatio: '16:9', supportsBatch: true, maxBatchCount: 4, supportsImageReference: true, maxImageReferences: 10 };
    driver.readJson.mockResolvedValue(serializeConnection({ name: '导入图片', catalogId: 'custom-openai', apiKey: 'excluded',
      baseUrl: 'https://custom.example/v1', selectedModels: [{ id: 'image-fixture', name: '图片', category: 'image',
        provider: 'old-identity', imageCapability: capability }] }));
    const file = new File(['fixture'], 'config.json');
    await chooseFile(file);
    expect(driver.readJson).toHaveBeenCalledWith(file);
    const entry = Object.entries(driver.state().config.providers).find(([, connection]) => connection.name === '导入图片')!;
    const [id, connection] = entry;
    expect(connection.apiKey).toBe('');
    expect(connection.selectedModels![0]).toMatchObject({ provider: id, imageCapability: capability });
    expect(driver.state().setPendingApiKeyConnectionId).toHaveBeenCalledWith(id);
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers[id].selectedModels![0].imageCapability).toEqual(capability);
  });

  it('导入万象分组配置时保留分组并生成独立身份，不导入 Key', async () => {
    driver.readJson.mockResolvedValue(serializeConnection({ name: '万象图片组', catalogId: 'relayonapi',
      relayonGroup: 'image', apiKey: 'excluded-fixture', selectedModels: [] }));
    await chooseFile(new File(['fixture'], 'relay.json'));
    const [id, connection] = Object.entries(driver.state().config.providers)
      .find(([, item]) => item.name === '万象图片组')!;
    expect(id).toMatch(/^relayonapi-/);
    expect(connection).toMatchObject({ catalogId: 'relayonapi', relayonGroup: 'image', apiKey: '' });
    expect(connection.baseUrl).toBe('https://api.relayonapi.com/v1');
    expect(driver.state().setPendingApiKeyConnectionId).toHaveBeenCalledWith(id);
  });

  it('拒绝导入指向非官方地址的万象分组，避免泄露后续填写的 Key', async () => {
    const before = Object.keys(driver.state().config.providers);
    driver.readJson.mockResolvedValue(serializeConnection({ name: '伪造万象', catalogId: 'relayonapi',
      relayonGroup: 'image', apiKey: '', baseUrl: 'https://evil.example/v1' }));
    await chooseFile(new File(['fixture'], 'relay.json'));
    expect(driver.toast).toHaveBeenCalledWith('万象分组配置的接口地址必须是官方地址', 'error');
    expect(Object.keys(driver.state().config.providers)).toEqual(before);
  });

  it('取消选择不读文件，内置连接和非法 JSON 不改变配置', async () => {
    const before = Object.keys(driver.state().config.providers);
    await chooseFile();
    expect(driver.readJson).not.toHaveBeenCalled();
    driver.readJson.mockResolvedValueOnce('{');
    await chooseFile(new File(['{'], 'bad.json'));
    expect(driver.toast).toHaveBeenCalledWith('文件里没有有效的连接配置', 'error');
    driver.readJson.mockResolvedValueOnce(serializeConnection({ name: '内置连接', catalogId: 'cccapi', apiKey: '' }));
    await chooseFile(new File(['fixture'], 'ccc.json'));
    expect(driver.toast).toHaveBeenCalledWith('该连接类型不支持导入', 'error');
    expect(Object.keys(driver.state().config.providers)).toEqual(before);
  });

  it('非法模型报告精确位置且整批不保存，不把有效模型部分导入', async () => {
    const before = structuredClone(driver.state().config.providers);
    const payload = JSON.parse(serializeConnection({ name: '拒绝导入', catalogId: 'custom-openai', apiKey: '', selectedModels: [
      { id: 'valid', name: '有效文本', category: 'text', provider: '' },
    ] }));
    payload.connection.selectedModels.push({ id: 'wrong-video', name: '视频返回文本', category: 'video', executionProfile: {
      preset: 'custom', protocol: { version: 2, mode: 'sync', submit: { method: 'POST', path: '/generate' },
        response: { type: 'json', result: { textPath: 'prompt' } } },
    } });
    driver.readJson.mockResolvedValue(JSON.stringify(payload));
    await chooseFile(new File(['fixture'], 'invalid.json'));
    expect(driver.toast).toHaveBeenCalledWith('连接配置未导入，请修正下方列出的模型配置问题后重试', 'error');
    expect(driver.state().config.providers).toEqual(before);
    expect(driver.state().setPendingApiKeyConnectionId).not.toHaveBeenCalled();
    expect(find(render(), (element) => element.props.children === 'connection.selectedModels.1.executionProfile.protocol.response.result')).toBeDefined();
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(Object.values(fresh.getState().config.providers).some((connection) => connection.name === '拒绝导入')).toBe(false);
  });

  it('自定义连接把 Key 填写和本地协议校验分开显示，不冒充已连接', () => {
    driver.state().setProviderConfig('custom-1', { apiKey: 'private-fixture', selectedModels: [
      { id: 'v', name: '待配置视频', category: 'video', provider: 'custom-1' },
    ] });
    const card = find(render(), (element) => typeof element.props.className === 'string'
      && element.props.className.split(' ').includes('provider-connection-card')
      && !!find(element.props.children, (child) => child.props.children === '待删除连接'))!;
    expect(find(card, (element) => element.props.children === 'Key 已填写')).toBeDefined();
    expect(find(card, (element) => element.props.children === '协议待配置')).toBeDefined();
    expect(find(card, (element) => element.props.children === '已连接')).toBeUndefined();
  });

  it.each([
    ['too-large', 'JSON 文件不能超过 8 MiB'], ['invalid-utf8', '文件必须使用 UTF-8 编码'],
  ] as const)('文件读取错误 %s 给出提示且不保存', async (code, message) => {
    const before = Object.keys(driver.state().config.providers);
    driver.readJson.mockRejectedValueOnce(new JsonFileTransferError(code));
    await chooseFile(new File(['fixture'], 'bad.json'));
    expect(driver.toast).toHaveBeenCalledWith(message, 'error');
    expect(Object.keys(driver.state().config.providers)).toEqual(before);
  });
});

describe('CCC 统一管理入口', () => {
  it('多组仅显示一张 CCC 卡片，汇总配置状态并从统一入口编辑全部分组', () => {
    addCccGroups();
    const cards = findAll(render(), (element) => typeof element.props.className === 'string'
      && element.props.className.split(' ').includes('provider-connection-card'));
    expect(cards).toHaveLength(3); // 两个自定义连接和一个 CCC 入口。
    const ccc = cards.filter((card) => find(card.props.children, (element) => element.props.children === 'CCC API'));
    expect(ccc).toHaveLength(1);
    expect(find(ccc[0], (element) => element.props.children === '1/2 组已配置')).toBeDefined();
    expect(find(ccc[0], (element) => element.props.children === '2 个模型')).toBeDefined();
    expect(find(ccc[0], (element) => element.props.children === '2 个分组')).toBeDefined();
    expect(find(ccc[0], (element) => element.props['aria-label'] === '删除 CCC API 全部分组')).toBeDefined();
    expect(find(ccc[0], (element) => element.props['data-tooltip'] === '复制配置（不含 API Key）')).toBeUndefined();
    (find(ccc[0], (element) => element.props['aria-label'] === '管理 CCC 分组')!.props.onClick as () => void)();
    const dialog = find(render(), (element) => 'onSaveCccGroups' in element.props)!;
    expect(dialog.props.isOpen).toBe(true);
    expect(dialog.props.providerConfigs).toBe(driver.state().config.providers);
    expect(driver.state().config.providers['cccapi-pro'].apiKey).toBe('pro-fixture');
    expect(dialog.props.onCopyCccGroup).toBeTypeOf('function');
    expect(dialog.props.onRemoveCccGroup).toBeTypeOf('function');
  });

  it('外层删除需确认全部分组，取消不修改配置，确认后清理全部 CCC 配置、凭据与模型', async () => {
    addCccGroups();
    driver.native = true;
    await driver.state().saveConfig();
    expect([...driver.secrets.values()]).toContain('pro-fixture');
    driver.listProjects.mockResolvedValue([{ id: 'two-groups' }]);
    driver.loadProject.mockResolvedValue({ id: 'two-groups', nodes: [
      { data: { provider: 'cccapi-free' } }, { data: { provider: 'cccapi-pro' } },
    ] });
    const requestRemoval = () => {
      const remove = find(render(), (element) => element.props['aria-label'] === '删除 CCC API 全部分组');
      expect(remove).toBeDefined();
      (remove!.props.onClick as () => void)();
    };
    requestRemoval();
    expect(find(render(), (element) => element.props.children === '移除全部 2 个 CCC 分组及其模型配置？')).toBeDefined();
    expect(driver.state().config.providers).toHaveProperty('cccapi-free');
    expect(driver.state().config.providers).toHaveProperty('cccapi-pro');
    (find(render(), (element) => element.props['aria-label'] === '取消删除')!.props.onClick as () => void)();
    expect(find(render(), (element) => element.props['aria-label'] === '确认删除')).toBeUndefined();
    requestRemoval();
    (find(render(), (element) => element.props['aria-label'] === '确认删除')!.props.onClick as () => void)();
    await vi.waitFor(() => expect(driver.toast).toHaveBeenCalledWith('连接已删除', 'success'));
    expect(driver.listProjects).toHaveBeenCalledOnce();
    expect(driver.loadProject).toHaveBeenCalledExactlyOnceWith('two-groups');
    expect(driver.saveProject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: 'two-groups', nodes: [{ data: { provider: undefined, model: undefined } }, { data: { provider: undefined, model: undefined } }],
    }));
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(Object.keys(fresh.getState().config.providers).sort()).toEqual(['custom-1', 'custom-2']);
    expect(fresh.getState().config.generalModels?.map((model) => model.id)).toEqual(['removed-model', 'kept-model']);
    expect([...driver.secrets.values()]).not.toContain('pro-fixture');
  });

  it('从管理页删除指定组并持久化，其他组的连接、Key 和模型保持独立', async () => {
    addCccGroups();
    driver.native = true;
    const dialog = find(render(), (element) => 'onRemoveCccGroup' in element.props)!;
    const removed = await (dialog.props.onRemoveCccGroup as (id: string) => Promise<boolean>)('cccapi-free');
    expect(removed).toBe(true);
    expect(driver.state().config.providers['cccapi-free']).toBeUndefined();
    expect(driver.state().config.providers['cccapi-pro'].apiKey).toBe('pro-fixture');
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers).not.toHaveProperty('cccapi-free');
    expect(fresh.getState().config.providers).toHaveProperty('cccapi-pro');
    expect(fresh.getState().config.providers['cccapi-pro'].apiKey).toBe('pro-fixture');
    expect(fresh.getState().config.generalModels?.filter((model) => model.providerConfigId.startsWith('cccapi'))
      .map((model) => model.providerConfigId)).toEqual(['cccapi-pro']);
  });
});

describe('万象 API 分组管理', () => {
  it('合并分组入口，删除单组时保留另一组和旧连接', async () => {
    driver.native = true;
    driver.state().saveProviderConfig('relayonapi', { name: '旧连接', apiKey: 'legacy-fixture', catalogId: 'relayonapi' });
    driver.state().saveProviderConfig('relayon-image', { name: '图片组', apiKey: 'image-fixture', catalogId: 'relayonapi', relayonGroup: 'image',
      selectedModels: [{ id: 'Image-2.5-Flare', name: 'Flare', category: 'image', provider: 'relayon-image' }] });
    driver.state().saveProviderConfig('relayon-video', { name: '视频组', apiKey: 'video-fixture', catalogId: 'relayonapi', relayonGroup: 'video' });
    const cards = findAll(render(), (element) => typeof element.props.className === 'string'
      && element.props.className.split(' ').includes('provider-connection-card'));
    const relayCards = cards.filter((card) => find(card, (element) => element.props['aria-label'] === '管理万象分组'));
    expect(relayCards).toHaveLength(1);
    expect(find(relayCards[0], (element) => element.props.children === '3/3 组已配置')).toBeDefined();
    const dialog = find(render(), (element) => 'onRemoveCccGroup' in element.props)!;
    expect(await (dialog.props.onRemoveCccGroup as (id: string) => Promise<boolean>)('relayon-image')).toBe(true);
    expect(driver.state().config.providers['relayon-image']).toBeUndefined();
    expect(driver.state().config.providers.relayonapi.apiKey).toBe('legacy-fixture');
    expect(driver.state().config.providers['relayon-video'].apiKey).toBe('video-fixture');
    const fresh = configStore();
    await fresh.getState().loadConfig();
    expect(fresh.getState().config.providers['relayon-image']).toBeUndefined();
    expect(fresh.getState().config.providers.relayonapi.apiKey).toBe('legacy-fixture');
    expect(fresh.getState().config.providers['relayon-video'].apiKey).toBe('video-fixture');
  });
});
