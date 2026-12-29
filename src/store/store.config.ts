/**
 * Config slice — API provider configuration (keys, URLs) persistence
 */
import type { StateCreator } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type { AppState } from './useAppStore';
import type {
  ApiProviderConfig,
  AppConfig,
  BaseNodeData,
  GeneralModelConfig,
  ProjectSettings,
  ProviderModelSelection,
} from '../types';
import {
  CCCAPI_BASE_URL,
  GRSAI_BASE_URL,
  GRSAI_GLOBAL_BASE_URL,
  GRSAI_LEGACY_BASE_URL,
  LIBAPI_BASE_URL,
} from '../constants/api';
import * as fileService from '../services/fileService';
import {
  setBaseDataDir,
  syncAuthorizedDirectories,
} from '../services/fileService';
import { setLocale, t } from '../i18n';
import { applyConfigPatch, ConfigConflictError, configValuesEqual, configWithoutSecrets, createConfigPatch } from '../services/configPatch';
import { replaySettingsDraft } from '../services/storage/configStorage';
import { areSettingsMutationsFrozen, registerSettingsPersistence } from '../services/configPersistenceQueue';
import { getCanvasZoomRange, MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM, normalizeCanvasZoom } from '../utils/canvasViewportPreferences';
import { getBuiltinAppearanceTheme, normalizeAppearanceTheme } from '../services/appearance/appearanceDefaults';
import { migrateLegacyAppearance } from '../services/appearance/appearanceMigration';
import { syncPerformanceModeRuntime } from '../services/performanceModeRuntime';
import { normalizeUiScale, syncUiScale } from '../services/uiScaleRuntime';
import { extractSafeProjectErrorReason } from '../utils/projectCreateError';
import { hydrateRunningHubAliases, isRunningHubCredentialAlias } from '../services/runninghubSiteCredentials';
import { normalizeComfyRefmodAssets } from '../utils/comfyRefmod';
import { assertMagpieMediaSelection, getProviderPolicy, readPositiveTokenCount, resolveMagpieContextWindow, resolveProviderCatalogId } from '../services/ai/providerPolicies';
import { normalizeMagpieBaseUrl } from '../services/ai/providerBaseUrl';
import { parseCreationProfile } from '../services/creationProfiles/creationProfileManifest';
import { getBillingStorageErrorMessage } from '../services/billing/billingStorageErrors';

const defaultConfig: AppConfig = {
  providers: {},
  theme: 'dark',
  appearance: getBuiltinAppearanceTheme('standard-dark'),
  canvasBackground: 'default',
  comfyUIUrl: 'http://127.0.0.1:8188',
  comfyUIPath: '',
  comfyMemoryPolicy: 'smart',
  generalModels: [],
  mascotVisible: false,
  interactionMode: 'default',
  canvasViewportMode: 'auto',
  canvasViewportZoom: 1,
  canvasViewportMinZoom: MIN_CANVAS_ZOOM,
  canvasViewportMaxZoom: MAX_CANVAS_ZOOM,
  nodeToolbarMode: 'icons',
  nodeLabelVisible: true,
  startupView: 'project-library',
  mcpPort: 27149,
  performanceMode: false,
  // language 不给默认值：未设置时按系统语言判定
};

const MODEL_PREF_KEY = 'canvas-model-prefs';

const DEFAULT_STORAGE_ROOT_ERROR = '所选目录无法打开现有新项目的素材，已保留原保存根目录。请重新选择项目原本所在的目录。';

class ProjectStorageRootError extends Error {
  constructor(cause: unknown, source: 'project' | 'billing' = 'project') {
    const reason = source === 'billing' ? t(getBillingStorageErrorMessage(cause)) : extractSafeProjectErrorReason(cause);
    const message = reason
      ? t('所选保存根目录不可用：{reason}，已保留原保存根目录。', { reason })
      : DEFAULT_STORAGE_ROOT_ERROR;
    super(message, { cause });
  }
}

async function verifyProjectStorageRoot({ baseDataDir, volcengineBillingPath }: Pick<AppConfig, 'baseDataDir' | 'volcengineBillingPath'>): Promise<void> {
  if (!fileService.isTauriEnv()) return;
  try {
    const { listNativeProjects } = await import('../services/indexedDb/nativeProjectRepository');
    const projectIds = (await listNativeProjects()).map((project) => project.id);
    if (projectIds.length || baseDataDir?.trim()) {
      await invoke('verify_native_project_storage_root', { baseDataDir, projectIds });
    }
  } catch (error) {
    throw new ProjectStorageRootError(error);
  }
  try {
    const { verifyBillingStorageRoot } = await import('../services/billing/volcengineBillingService');
    await verifyBillingStorageRoot({ baseDataDir, volcengineBillingPath });
  } catch (error) {
    throw new ProjectStorageRootError(error, 'billing');
  }
}

function syncNodeToolbarMode(mode: AppConfig['nodeToolbarMode']): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.nodeToolbarMode = mode ?? 'icons';
}

function syncNodeLabelVisible(visible: AppConfig['nodeLabelVisible']): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.nodeLabelVisible = visible === false ? 'false' : 'true';
}

function syncPerformanceMode(enabled: AppConfig['performanceMode']): void {
  syncPerformanceModeRuntime(enabled === true);
  if (typeof document === 'undefined') return;
  document.documentElement.toggleAttribute('data-performance-mode', enabled === true);
}

function migrateLegacyPerformanceMode(config: AppConfig): AppConfig {
  const { graphicsCompatibilityMode, ...current } = config;
  return {
    ...current,
    performanceMode: current.performanceMode ?? graphicsCompatibilityMode ?? false,
  };
}

function hasAppearanceSnapshot(value: AppConfig['appearance']): boolean {
  return Boolean(value?.id && value.mode && value.canvas?.kind);
}

/** 加载和保存回读都从原记录还原外观，避免用默认深色遮住旧字段。 */
function restoredAppearance(saved: AppConfig) {
  const current = saved.appearance;
  if (!current) return migrateLegacyAppearance(saved);
  if (hasAppearanceSnapshot(current) || (!saved.theme && !saved.canvasBackground)) {
    return normalizeAppearanceTheme(current);
  }
  // 旧记录首次按字段保存可能只留下图片引用或网格大小。已改过的背景类型优先。
  const mode = current.mode ?? saved.theme;
  const legacy = migrateLegacyAppearance({ ...saved, theme: mode });
  if (!saved.canvasBackground || (current.canvas?.kind && current.canvas.kind !== legacy.canvas.kind)) {
    return normalizeAppearanceTheme({ ...current, mode });
  }
  return normalizeAppearanceTheme({
    ...current, mode, id: current.id ?? legacy.id, canvas: { ...legacy.canvas, ...current.canvas },
  });
}

interface RemovedModelReferences {
  generalModelIds: Set<string>;
  providerIds: Set<string>;
  providerPrefixes: string[];
}

export interface ConfigSlice {
  config: AppConfig;
  /** IndexedDB 配置已成功读取；为 false 时禁止持久化默认配置。 */
  configHydrated: boolean;
  configSaveStatus: 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict';
  configSaveError: string | null;
  configRevision: number;
  configDirty: boolean;
  /** 运行时基线只保留普通字段；不含 API Key。 */
  configEditBaseline: Record<string, unknown>;
  configPersistedBaseline: unknown;
  configSecretChanges: Record<string, string>;
  configSecretReadErrors: string[];
  updateConfig: (config: Partial<AppConfig>) => void;
  setProviderKey: (providerName: string, key: string) => void;
  setProviderUrl: (providerName: string, url: string) => void;
  setProviderConfig: (providerName: string, cfg: Partial<ApiProviderConfig>) => void;
  saveProviderConfig: (providerName: string, cfg: ApiProviderConfig) => void;
  removeProviderConfig: (providerNames: string | readonly string[]) => Promise<void>;
  addGeneralModel: (model: Omit<GeneralModelConfig, 'id'>) => void;
  updateGeneralModel: (id: string, model: Partial<GeneralModelConfig>) => void;
  removeGeneralModel: (id: string) => void;
  /** 失败始终拒绝并保留修改；保留 throwOnError 参数兼容既有调用方。 */
  saveConfig: (options?: { silent?: boolean; throwOnError?: boolean; rollbackNewProviderId?: string }) => Promise<void>;
  loadConfig: () => Promise<void>;
}

function createGeneralModelId(providerConfigId: string, modelId: string): string {
  const safeProviderId = providerConfigId.replace(/[^a-zA-Z0-9_-]/g, '-');
  let hash = 2166136261;
  for (let index = 0; index < modelId.length; index += 1) {
    hash ^= modelId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `provider-${safeProviderId}-${(hash >>> 0).toString(36)}`;
}

function syncProviderModels(
  generalModels: GeneralModelConfig[],
  providerConfigId: string,
  config: ApiProviderConfig,
): GeneralModelConfig[] {
  if (!getProviderPolicy(config.catalogId).syncGeneralModels || config.selectedModels === undefined) {
    return generalModels;
  }

  const linkedModels = new Map(
    generalModels
      .filter((model) => model.providerConfigId === providerConfigId)
      .map((model) => [model.modelId, model]),
  );
  const otherModels = generalModels.filter((model) => model.providerConfigId !== providerConfigId);
  const magpieCatalog = config.catalogId === 'magpie'
    ? new Map(config.catalogModels?.map((model) => [model.id, model])) : undefined;
  const selectedModels = config.selectedModels.map((model) => {
    const existing = linkedModels.get(model.id);
    const listed = magpieCatalog?.get(model.id);
    const textLimits = listed?.category === 'text' ? listed.catalogTextLimits : undefined;
    if (magpieCatalog) {
      assertMagpieMediaSelection(model);
      if (listed && model.category !== listed.category) {
        throw new Error(`模型“${model.name}”的类别与当前 Magpie 目录不一致，请核对模型与调用协议`);
      }
    }
    const contextWindow = magpieCatalog
      ? model.category === 'text' ? resolveMagpieContextWindow({ ...model, catalogTextLimits: textLimits }) : undefined
      : Object.hasOwn(model, 'contextWindow') ? model.contextWindow : existing?.contextWindow;
    const catalogMaxOutputTokens = model.category === 'text' && textLimits?.source === 'magpie'
      ? readPositiveTokenCount(textLimits.maxOutputTokens) : undefined;
    return {
      id: existing?.id || createGeneralModelId(providerConfigId, model.id),
      name: model.name,
      modelId: model.id,
      category: model.category,
      contextWindow,
      ...(catalogMaxOutputTokens !== undefined ? { catalogMaxOutputTokens } : {}),
      description: model.description ?? existing?.description,
      inputModalities: model.inputModalities ?? existing?.inputModalities,
      providerConfigId,
      executionProfile: model.executionProfile,
      imageReferenceRequestMode: Object.hasOwn(model, 'imageReferenceRequestMode')
        ? model.imageReferenceRequestMode : existing?.imageReferenceRequestMode,
      videoCapability: model.videoCapability,
      imageCapability: Object.hasOwn(model, 'imageCapability') ? model.imageCapability : existing?.imageCapability,
    } satisfies GeneralModelConfig;
  });
  return [...otherModels, ...selectedModels];
}

function collectRemovedModelReferences(
  config: AppConfig,
  removed: ReadonlySet<string>,
): RemovedModelReferences {
  const providerIds = new Set<string>();
  for (const id of removed) {
    // runninghub 只保存工作流凭据，删除模型连接时才清理 runninghub/ 模型。
    if (id === 'runninghub') continue;
    providerIds.add(id);
    if (id === 'runninghub-model') providerIds.add('runninghub');
    const provider = config.providers[id];
    const grouped = provider?.catalogId === 'cccapi' || provider?.catalogId === 'relayonapi'
      || (id === 'relayonapi' && !provider?.catalogId);
    // 旧分组缓存可能写着目录的厂商名，只清当前连接的模型。
    if (grouped || !provider) continue;
    if (provider.catalogId && provider.catalogId !== 'custom-openai') providerIds.add(provider.catalogId);
    for (const model of provider.selectedModels ?? []) providerIds.add(model.provider);
  }
  return {
    generalModelIds: new Set((config.generalModels ?? [])
      .filter((model) => removed.has(model.providerConfigId)).map((model) => model.id)),
    providerIds,
    providerPrefixes: [...providerIds].map((id) => `${id}/`),
  };
}

function isRemovedModelReference(
  value: string | undefined,
  references: RemovedModelReferences,
): boolean {
  if (!value) return false;
  if (references.generalModelIds.has(value)) return true;
  if (value.startsWith('general/')) {
    return references.generalModelIds.has(value.slice('general/'.length));
  }
  return references.providerPrefixes.some((prefix) => value.startsWith(prefix));
}

function clearProjectModelReferences(
  settings: ProjectSettings | undefined,
  references: RemovedModelReferences,
): ProjectSettings | undefined {
  if (!settings) return settings;

  let changed = isRemovedModelReference(settings.visionModelId, references);
  const defaultModels = Object.fromEntries(
    Object.entries(settings.defaultModels ?? {}).filter(([, model]) => {
      const removed = isRemovedModelReference(model, references);
      changed ||= removed;
      return !removed;
    }),
  ) as NonNullable<ProjectSettings['defaultModels']>;
  if (!changed) return settings;

  const next = { ...settings };
  if (isRemovedModelReference(next.visionModelId, references)) delete next.visionModelId;
  if (Object.keys(defaultModels).length > 0) next.defaultModels = defaultModels;
  else delete next.defaultModels;
  return next;
}

function clearNodeModelReferences<T extends { data: BaseNodeData }>(
  nodes: T[],
  references: RemovedModelReferences,
): { nodes: T[]; changed: boolean } {
  let changed = false;
  const nextNodes = nodes.map((node) => {
    const removed = isRemovedModelReference(node.data.model, references)
      || (!!node.data.provider && references.providerIds.has(node.data.provider));
    if (!removed) return node;
    changed = true;
    return {
      ...node,
      data: { ...node.data, model: undefined, provider: undefined },
    };
  });
  return { nodes: changed ? nextNodes : nodes, changed };
}

function clearLocalModelPreferences(references: RemovedModelReferences): void {
  try {
    const raw = globalThis.localStorage?.getItem(MODEL_PREF_KEY);
    if (!raw) return;
    const prefs = JSON.parse(raw) as Record<string, unknown>;
    let changed = false;
    for (const [nodeType, model] of Object.entries(prefs)) {
      if (typeof model === 'string' && isRemovedModelReference(model, references)) {
        delete prefs[nodeType];
        changed = true;
      }
    }
    if (changed) globalThis.localStorage?.setItem(MODEL_PREF_KEY, JSON.stringify(prefs));
  } catch {
    // localStorage 不可用或旧偏好格式损坏时，不阻断连接删除。
  }
}

interface LegacyGeneralModelConfig extends Omit<GeneralModelConfig, 'providerConfigId'> {
  providerConfigId?: string;
  openaiUrl?: string;
  apiKey?: string;
}

function sanitizeGeneralModel(
  model: LegacyGeneralModelConfig,
  providerConfigId: string,
): GeneralModelConfig {
  return {
    id: model.id,
    name: model.name,
    modelId: model.modelId,
    category: model.category,
    contextWindow: model.contextWindow,
    ...(model.catalogMaxOutputTokens !== undefined ? { catalogMaxOutputTokens: model.catalogMaxOutputTokens } : {}),
    description: model.description,
    inputModalities: model.inputModalities,
    providerConfigId,
    executionProfile: model.executionProfile,
    imageReferenceRequestMode: model.imageReferenceRequestMode,
    videoCapability: model.videoCapability,
    imageCapability: model.imageCapability,
  };
}

// 媒体回执按模型 JSON 核对输入。草稿沿用重载时的字段顺序，保留原值和可选字段的缺省状态。
function orderGeneralModelFields(model: GeneralModelConfig): GeneralModelConfig {
  if (!model.providerConfigId) return model;
  const keys = Object.keys(model);
  const saved = Object.entries(sanitizeGeneralModel(model, model.providerConfigId))
    .filter(([key]) => Object.hasOwn(model, key));
  if (saved.every(([key], index) => key === keys[index])) return model;
  return { ...Object.fromEntries(saved), ...model };
}

const TIANHE_GLM_53_MODEL_ID = 'GLM-5.3';

function upgradeTianheGlmSelections(models?: ProviderModelSelection[]): ProviderModelSelection[] | undefined {
  if (!models) return models;
  const legacy = models.find((model) => model.id === TIANHE_GLM_53_MODEL_ID && model.category === 'text'
    && !model.inputModalitiesManual && !model.inputModalities?.includes('image'));
  if (!legacy) return models;
  return models.map((model) => model === legacy ? { ...model, inputModalities: ['text', 'image'] } : model);
}

function upgradeTianheGlmConnection(providerId: string, provider: ApiProviderConfig): ApiProviderConfig {
  if (resolveProviderCatalogId(providerId, provider) !== 'tianhe') return provider;
  const selectedModels = upgradeTianheGlmSelections(provider.selectedModels);
  const catalogModels = upgradeTianheGlmSelections(provider.catalogModels);
  if (selectedModels === provider.selectedModels && catalogModels === provider.catalogModels) return provider;
  return { ...provider, selectedModels, catalogModels };
}

function migrateLegacyGeneralModels(config: AppConfig): AppConfig {
  let providersChanged = false;
  const normalizedProviders = Object.fromEntries(
    Object.entries(config.providers).map(([providerId, provider]) => {
      const normalizedBaseUrl = provider.baseUrl?.trim().replace(/\/+$/, '');
      const isCcc = provider.catalogId === 'cccapi' || (!provider.catalogId && providerId === 'cccapi');
      if (isCcc && !normalizedBaseUrl) {
        providersChanged = true;
        return [providerId, { ...provider, baseUrl: CCCAPI_BASE_URL }];
      }
      const isGrsai = providerId === 'grsai' || provider.catalogId === 'grsai';
      const isLegacyGrsaiUrl = normalizedBaseUrl === GRSAI_LEGACY_BASE_URL
        || normalizedBaseUrl === `${GRSAI_LEGACY_BASE_URL}/v1`
        || normalizedBaseUrl === GRSAI_GLOBAL_BASE_URL;
      if (!isGrsai || !isLegacyGrsaiUrl) {
        const upgraded = upgradeTianheGlmConnection(providerId, provider);
        if (upgraded !== provider) providersChanged = true;
        return [providerId, upgraded];
      }
      providersChanged = true;
      return [providerId, { ...provider, baseUrl: GRSAI_BASE_URL }];
    }),
  );
  const normalizedConfig = providersChanged
    ? { ...config, providers: normalizedProviders }
    : config;
  const generalModels = (normalizedConfig.generalModels ?? []) as LegacyGeneralModelConfig[];
  if (generalModels.length === 0) return normalizedConfig;

  const providers = { ...normalizedConfig.providers };
  const connectionBySignature = new Map<string, string>();
  for (const [providerId, provider] of Object.entries(providers)) {
    if (provider.catalogId !== 'custom-openai') continue;
    // anthropicUrl 从未参与任何请求，签名里去掉它等于把同网关的旧模型并成一条连接
    connectionBySignature.set(`${provider.baseUrl || ''}\u0000${provider.apiKey}`, providerId);
  }

  let nextCustomIndex = 1;
  const migratedModels = generalModels.map((model) => {
    if (model.providerConfigId) {
      const sanitized = sanitizeGeneralModel(model, model.providerConfigId);
      const provider = providers[model.providerConfigId];
      if (model.modelId !== TIANHE_GLM_53_MODEL_ID || model.category !== 'text'
        || resolveProviderCatalogId(model.providerConfigId, provider) !== 'tianhe') return sanitized;
      const selection = provider?.selectedModels?.find((candidate) => candidate.id === model.modelId && candidate.category === 'text');
      return selection
        ? { ...sanitized, inputModalities: selection.inputModalities }
        : sanitized;
    }
    const signature = `${model.openaiUrl || ''}\u0000${model.apiKey || ''}`;
    let providerConfigId = connectionBySignature.get(signature);
    if (!providerConfigId) {
      do {
        providerConfigId = `custom-${nextCustomIndex}`;
        nextCustomIndex += 1;
      } while (providers[providerConfigId]);
      providers[providerConfigId] = {
        name: model.name || '自定义接口',
        apiKey: model.apiKey || '',
        baseUrl: model.openaiUrl || '',
        catalogId: 'custom-openai',
        selectedModels: [],
      };
      connectionBySignature.set(signature, providerConfigId);
    }
    const provider = providers[providerConfigId];
    if (!provider.selectedModels?.some((selection) => selection.id === model.modelId)) {
      provider.selectedModels = [
        ...(provider.selectedModels ?? []),
        {
          id: model.modelId,
          name: model.name,
          category: model.category,
          provider: providerConfigId,
          imageReferenceRequestMode: model.imageReferenceRequestMode,
        },
      ];
    }
    return sanitizeGeneralModel(model, providerConfigId);
  });

  return { ...normalizedConfig, providers, generalModels: migratedModels };
}

function removeNewProvider(config: AppConfig, id: string): void {
  delete config.providers[id];
  config.generalModels = config.generalModels?.filter((model) => model.providerConfigId !== id);
}

export const createConfigSlice: StateCreator<AppState, [], [], ConfigSlice> = (rawSet, get) => {
  let tail: Promise<unknown> = Promise.resolve();
  const pendingProviderCreations = new Map<string, { failed: boolean }>();
  type ConfigDraft = { config: AppConfig; secretChanges: Record<string, string>; conflict: boolean };
  const queuedSaves = new Set<ConfigDraft>();
  let draftConflict = false;
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
  const set = (
    partial: Partial<AppState> | ((state: AppState) => Partial<AppState>),
    { reconcile = false }: { reconcile?: boolean } = {},
  ) => rawSet((state) => {
    if (!reconcile && areSettingsMutationsFrozen()) return {};
    const next = typeof partial === 'function' ? partial(state) : partial;
    if (!next.config || next.config === state.config) return next;
    const secretChanges = { ...state.configSecretChanges };
    const providers = hydrateRunningHubAliases(next.config.providers);
    for (const [id, provider] of Object.entries(providers)) {
      if (isRunningHubCredentialAlias(id, provider)) {
        providers[id] = { ...provider };
        delete providers[id].apiKeyRef;
        Reflect.deleteProperty(providers[id], 'apiKeyRevision');
        delete secretChanges[id];
        continue;
      }
      if (provider.apiKey !== state.config.providers[id]?.apiKey && provider.apiKey) secretChanges[id] = crypto.randomUUID();
      if (!provider.apiKeyRef && state.config.providers[id]?.apiKeyRef) {
        providers[id] = { ...provider, apiKeyRef: state.config.providers[id].apiKeyRef };
      }
      // 表单重建渠道对象时也保留凭据版本；只有持久化提交可以推进版本。
      const revision = Reflect.get(state.config.providers[id] ?? {}, 'apiKeyRevision');
      providers[id] = { ...providers[id] };
      if (revision === undefined) Reflect.deleteProperty(providers[id], 'apiKeyRevision');
      else Reflect.set(providers[id], 'apiKeyRevision', revision);
    }
    for (const id of Object.keys(secretChanges)) if (!providers[id]) delete secretChanges[id];
    const config = { ...next.config, providers };
    const models = config.generalModels;
    if (models && models !== state.config.generalModels) {
      const ordered = models.map(orderGeneralModelFields);
      if (ordered.some((model, index) => model !== models[index])) config.generalModels = ordered;
    }
    const dirty = Object.keys(secretChanges).length > 0 || !configValuesEqual(configWithoutSecrets(config), state.configEditBaseline);
    if (!dirty) draftConflict = false;
    return { ...next, config, configSecretChanges: secretChanges, configDirty: dirty,
      configRevision: state.configRevision + 1,
      configSaveStatus: state.configSaveStatus === 'saving' ? 'saving' : dirty ? 'dirty' : 'idle',
      configSaveError: null };
  });
  const rollbackNewProvider = (id: string) => set((state) => {
    const config = { ...state.config, providers: { ...state.config.providers } };
    removeNewProvider(config, id);
    return { config };
  }, { reconcile: true });
  registerSettingsPersistence('config', {
    flush: async (retry) => {
      await tail;
      const state = get();
      if ((state.configDirty && state.configSaveStatus !== 'error' && state.configSaveStatus !== 'conflict')
        || (retry && state.configSaveError !== null)) await state.saveConfig({ silent: true });
      await tail;
    },
    hasUnsaved: () => get().configDirty || get().configSaveError !== null,
  });
  return {
  config: { ...defaultConfig },
  configHydrated: false,
  configSaveStatus: 'idle',
  configSaveError: null,
  configRevision: 0,
  configDirty: false,
  configEditBaseline: configWithoutSecrets(defaultConfig),
  configPersistedBaseline: null,
  configSecretChanges: {},
  configSecretReadErrors: [],

  updateConfig: (partial) => {
    if (areSettingsMutationsFrozen()) return;
    set((state) => {
      const config = { ...state.config, ...partial };
      if ('creationProfiles' in partial) {
        if (partial.creationProfiles && partial.creationProfiles.length > 64) throw new Error('最多保存 64 个创作组合包');
        config.creationProfiles = partial.creationProfiles?.map(parseCreationProfile);
      }
      if ('comfyRefmodAssets' in partial) config.comfyRefmodAssets = normalizeComfyRefmodAssets(partial.comfyRefmodAssets);
      if ('uiScale' in partial) {
        config.uiScale = partial.uiScale === undefined ? undefined : normalizeUiScale(partial.uiScale);
      }
      if ('canvasViewportMinZoom' in partial || 'canvasViewportMaxZoom' in partial || 'canvasViewportZoom' in partial) {
        const { minZoom, maxZoom } = getCanvasZoomRange(config);
        config.canvasViewportMinZoom = minZoom;
        config.canvasViewportMaxZoom = maxZoom;
        config.canvasViewportZoom = normalizeCanvasZoom(config.canvasViewportZoom, config);
      }
      return { config };
    });
    if ('nodeToolbarMode' in partial) {
      syncNodeToolbarMode(partial.nodeToolbarMode);
    }
    if ('nodeLabelVisible' in partial) {
      syncNodeLabelVisible(partial.nodeLabelVisible);
    }
    if ('performanceMode' in partial) {
      syncPerformanceMode(partial.performanceMode);
    }
    if ('uiScale' in partial) {
      void syncUiScale(partial.uiScale);
    }
    if ('language' in partial) {
      setLocale(partial.language);
    }
  },

  setProviderKey: (providerName, key) => get().setProviderConfig(providerName, { apiKey: key }),
  setProviderUrl: (providerName, url) => get().setProviderConfig(providerName, { baseUrl: url }),

  setProviderConfig: (providerName, cfg) =>
    set((state) => ({
      config: {
        ...state.config,
        providers: {
          ...state.config.providers,
          [providerName]: {
            ...(state.config.providers[providerName] || { name: providerName, apiKey: '' }),
            ...cfg,
          },
        },
      },
    })),

  saveProviderConfig: (providerName, cfg) => {
    // 声明式任务恢复读取连接保存的地址；分享省略默认地址时也保留完整执行身份。
    const nextConfig = cfg.catalogId === 'libapi' || (!cfg.catalogId && providerName === 'libapi')
      ? { ...cfg, baseUrl: cfg.baseUrl?.trim() || LIBAPI_BASE_URL }
      : cfg.catalogId === 'magpie' ? { ...cfg, baseUrl: normalizeMagpieBaseUrl(cfg.baseUrl) || undefined }
        : upgradeTianheGlmConnection(providerName, cfg);
    set((state) => ({
      config: {
        ...state.config,
        providers: { ...state.config.providers, [providerName]: nextConfig },
        generalModels: syncProviderModels(
          state.config.generalModels ?? [],
          providerName,
          nextConfig,
        ),
      },
    }));
  },

  removeProviderConfig: async (providerNames) => {
    if (areSettingsMutationsFrozen()) return;
    const state = get();
    const removed = new Set(typeof providerNames === 'string' ? [providerNames] : providerNames);
    if (!removed.size) return;
    const references = collectRemovedModelReferences(state.config, removed);
    const providers = { ...state.config.providers };
    for (const id of removed) delete providers[id];

    const nextNodes = clearNodeModelReferences(state.nodes, references);
    const now = Date.now();
    let currentProjectChanged = nextNodes.changed;
    const nextProjects = state.projects.map((project) => {
      const settings = clearProjectModelReferences(project.settings, references);
      if (settings === project.settings) return project;
      if (project.id === state.currentProjectId) currentProjectChanged = true;
      return { ...project, settings, updatedAt: now };
    });

    const nextConfig: AppConfig = {
      ...state.config,
      providers,
      generalModels: (state.config.generalModels ?? []).filter(
        (model) => !removed.has(model.providerConfigId),
      ),
    };
    if (isRemovedModelReference(nextConfig.assistantModelId, references)) {
      nextConfig.assistantModelId = undefined;
    }
    if (isRemovedModelReference(nextConfig.assistantImageModelId, references)) {
      nextConfig.assistantImageModelId = undefined;
    }
    if (isRemovedModelReference(nextConfig.assistantVideoModelId, references)) {
      nextConfig.assistantVideoModelId = undefined;
    }

    if (nextNodes.changed) state.commitToHistory();
    clearLocalModelPreferences(references);
    set({ config: nextConfig, nodes: nextNodes.nodes, projects: nextProjects });

    // 原生凭据由保存配置的事务成功后清理；保存失败不能先删掉 Key。

    const currentProjectId = state.currentProjectId;
    let cleanupFailed = false;
    if (currentProjectChanged && currentProjectId) {
      try { cleanupFailed = await get().saveCurrentProjectSilent() !== currentProjectId; }
      catch { cleanupFailed = true; }
    }

    const savedIds = new Set<string>();
    const activeNativeOwnerId = (() => {
      const current = state.projects.find((item) => item.id === currentProjectId);
      const binding = current && 'nativeView' in current ? (current as { nativeView?: { projectId?: string } }).nativeView : undefined;
      return binding?.projectId ?? null;
    })();
    try {
      const { listProjectCatalog } = await import('../services/projectModelRouter');
      const { readNativeProjectCapture, saveNativeProjectView, updateNativeProjectMetadata } = await import('../services/indexedDb/nativeProjectRepository');
      const catalog = await listProjectCatalog({ isolateInvalidNativeProjects: true });
      for (const entry of catalog) {
        if (entry.project.id === activeNativeOwnerId) continue;
        try {
          const capture = await readNativeProjectCapture(entry.project.id);
          if (!capture) continue;
          const { project, canvases } = capture.aggregate;
          const settings = clearProjectModelReferences(project.defaultSettings, references);
          if (settings !== project.defaultSettings) {
            await updateNativeProjectMetadata({
              projectId: project.id,
              expectedProjectEpoch: project.epoch,
              defaultSettings: settings,
            });
            savedIds.add(project.id);
          }
          for (const canvas of canvases) {
            if (canvas.id === currentProjectId) continue;
            const cleared = clearNodeModelReferences(canvas.nodes as Array<{ data: BaseNodeData }>, references);
            if (!cleared.changed) continue;
            await saveNativeProjectView({
              projectId: project.id,
              expectedProjectEpoch: project.epoch,
              canvasId: canvas.id,
              episodeId: canvas.episodeId,
              expectedCanvasEpoch: canvas.epoch,
              expectedCanvasRevision: canvas.revision,
              document: { nodes: cleared.nodes, edges: canvas.edges, groups: canvas.groups },
            });
            savedIds.add(canvas.id);
          }
        } catch { cleanupFailed = true; }
      }
    } catch { cleanupFailed = true; }
    if (savedIds.size) {
      set((latest) => ({
        projects: latest.projects.map((project) => (
          savedIds.has(project.id) ? { ...project, updatedAt: now } : project
        )),
      }));
    }
    if (cleanupFailed) throw new Error('连接已删除，但部分项目的模型引用清理失败，请检查相关项目');
  },

  addGeneralModel: (model) =>
    set((state) => ({
      config: {
        ...state.config,
        generalModels: [
          ...(state.config.generalModels || []),
          { ...model, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6) },
        ],
      },
    })),

  updateGeneralModel: (id, model) =>
    set((state) => ({
      config: {
        ...state.config,
        generalModels: (state.config.generalModels || []).map((m) =>
          m.id === id ? { ...m, ...model } : m,
        ),
      },
    })),

  removeGeneralModel: (id) =>
    set((state) => ({
      config: {
        ...state.config,
        generalModels: (state.config.generalModels || []).filter((m) => m.id !== id),
      },
    })),

  saveConfig: (options) => {
    const newProviderId = options?.rollbackNewProviderId;
    if (!get().configHydrated) {
      if (newProviderId) rollbackNewProvider(newProviderId);
      const message = '配置尚未完成加载，不能保存设置';
      if (!get().configSaveError) rawSet({ configSaveStatus: 'error', configSaveError: message });
      const rejected = Promise.reject<void>(new Error(message));
      void rejected.catch(() => {});
      return rejected;
    }
    const queued = { config: structuredClone(get().config), secretChanges: { ...get().configSecretChanges }, conflict: draftConflict };
    queuedSaves.add(queued);
    const revision = get().configRevision;
    const hydrated = get().configHydrated;
    const earlierCreations = [...pendingProviderCreations];
    const creation = newProviderId ? { failed: false } : undefined;
    if (newProviderId && creation) pendingProviderCreations.set(newProviderId, creation);
    return enqueue(async () => {
      queuedSaves.delete(queued);
      const { config: snapshot, secretChanges } = queued;
      let committed: unknown;
      let committedFailure: unknown;
      let unstored: string[] = [];
      let directoriesSynced = false;
      try {
        for (const [id, earlier] of earlierCreations) {
          if (!earlier.failed || id === newProviderId) continue;
          removeNewProvider(snapshot, id);
          delete secretChanges[id];
        }
        if (!hydrated) throw new Error('配置尚未完成加载，不能保存设置');
        if (queued.conflict) throw new ConfigConflictError();
        rawSet({ configSaveStatus: 'saving', configSaveError: null });
        const normalized = migrateLegacyGeneralModels(snapshot);
        const submitted = configWithoutSecrets(normalized);
        const { configEditBaseline, configPersistedBaseline: baseline } = get();
        const persistedAppearance = (baseline as AppConfig | null)?.appearance;
        // 首次编辑以磁盘上的外观为补丁起点，补齐所有缺失字段。其它保存仍按用户改动合并。
        const completeAppearance = !hasAppearanceSnapshot(persistedAppearance)
          && !configValuesEqual(configEditBaseline.appearance, submitted.appearance);
        const changes = createConfigPatch(completeAppearance
          ? { ...configEditBaseline, appearance: persistedAppearance }
          : configEditBaseline, submitted);
        if (changes.some((change) => change.path[0] === 'baseDataDir')) await verifyProjectStorageRoot(normalized);
        try {
          unstored = await fileService.saveConfig(normalized, {
            baseline, changes, secretChanges, rollbackNewProviderId: newProviderId,
            onCommitted: (value) => { committed = value; },
          });
        } catch (error) {
          if (committed === undefined) throw error;
          // 数据库已提交而后续清理失败：仍需推进基线，否则后续撤回/重建会误判为没有修改。
          committedFailure = error;
        }
        if (!Array.isArray(unstored)) throw new Error('配置保存结果无效');
        // 兼容没有附带提交快照的保存适配器；生产路径由真实事务返回快照。
        committed ??= applyConfigPatch(configWithoutSecrets(baseline), changes, false);
        const saved = committed as AppConfig;
        const ordinary = configWithoutSecrets(migrateLegacyGeneralModels({
          ...defaultConfig, ...saved, appearance: restoredAppearance(saved),
        }));
        const latest = get();
        const oldProviders = (configWithoutSecrets(baseline).providers ?? {}) as Record<string, Record<string, unknown>>;
        const savedProviders = (ordinary.providers ?? {}) as Record<string, Record<string, unknown>>;
        const replay = (entry: ConfigDraft, unread?: Set<string>) => {
          const { config: draft, secretChanges: secrets } = entry;
          const result = replaySettingsDraft(submitted, ordinary, configWithoutSecrets(draft));
          const merged = result.config as unknown as AppConfig;
          entry.conflict ||= result.conflict;
          for (const id of Object.keys(secrets)) {
            if (secrets[id] === secretChanges[id] || !oldProviders[id] || savedProviders[id]) continue;
            // 外窗删除了正在改 Key 的连接。保留本地草稿，禁止在下次保存时重建连接。
            merged.providers[id] = { ...draft.providers[id] };
            entry.conflict = true;
          }
          for (const [id, provider] of Object.entries(merged.providers ?? {})) {
            // Web 只提交凭据版本。只有回读到本次版本且没有持久化引用，才能沿用本会话的输入。
            const changedHere = secretChanges[id] && (!unstored.includes(id)
              || (savedProviders[id]?.apiKeyRevision === secretChanges[id] && !savedProviders[id]?.apiKeyRef));
            const hasLaterEdit = secrets[id] && secrets[id] !== secretChanges[id];
            const sameCredential = oldProviders[id]?.apiKeyRevision === savedProviders[id]?.apiKeyRevision
              && oldProviders[id]?.apiKeyRef === savedProviders[id]?.apiKeyRef;
            if (hasLaterEdit && !changedHere && !sameCredential) entry.conflict = true;
            provider.apiKey = hasLaterEdit || changedHere || sameCredential ? draft.providers[id]?.apiKey ?? '' : '';
            if (changedHere) unread?.delete(id);
            else if (!sameCredential && provider.apiKeyRef && !hasLaterEdit) unread?.add(id);
            if (changedHere && secrets[id] === secretChanges[id]) delete secrets[id];
          }
          merged.providers = hydrateRunningHubAliases(merged.providers);
          entry.config = merged;
        };
        const unread = new Set(latest.configSecretReadErrors);
        const live = { config: latest.config, secretChanges: { ...latest.configSecretChanges }, conflict: draftConflict };
        replay(live, unread);
        const { config: merged, secretChanges: nextSecrets } = live;
        draftConflict = live.conflict;
        for (const id of unread) if (!merged.providers[id]) unread.delete(id);
        // 每个排队快照只重放它在本次提交之后的改动，不能把刚合入的外部字段当成用户撤销。
        if (queuedSaves.size && !configValuesEqual(submitted, ordinary)) {
          for (const waiting of queuedSaves) replay(waiting);
        }
        const dirty = Object.keys(nextSecrets).length > 0 || !configValuesEqual(configWithoutSecrets(merged), ordinary);
        rawSet({ config: merged, configPersistedBaseline: configWithoutSecrets(committed), configEditBaseline: ordinary,
          configSecretChanges: nextSecrets, configSecretReadErrors: [...unread], configDirty: dirty });
        syncNodeToolbarMode(merged.nodeToolbarMode);
        syncNodeLabelVisible(merged.nodeLabelVisible);
        syncPerformanceMode(merged.performanceMode);
        void syncUiScale(merged.uiScale);
        setLocale(merged.language);
        await syncAuthorizedDirectories({ ...merged, baseDataDir: ordinary.baseDataDir as AppConfig['baseDataDir'] });
        setBaseDataDir(ordinary.baseDataDir as AppConfig['baseDataDir']);
        directoriesSynced = true;
        try {
          await import('../services/billing/volcengineBillingService')
            .then(({ syncBillingStoragePath }) => syncBillingStoragePath(merged));
        } catch (error) {
          get().showToast(t('设置已保存，但火山方舟账本目录同步失败：{reason}', { reason: t(getBillingStorageErrorMessage(error)) }), 'error');
        }
        if (committedFailure !== undefined) throw committedFailure;
        if (unstored.length) throw new Error('配置已保存，但凭据存储不可用，API Key 仅本次会话有效');
        rawSet(draftConflict
          ? { configSaveStatus: 'conflict', configSaveError: new ConfigConflictError().message }
          : { configSaveStatus: get().configDirty ? 'dirty' : 'saved', configSaveError: null });
        if (!draftConflict && !options?.silent && get().configRevision === revision) get().showToast('设置已保存');
      } catch (error) {
        if (newProviderId && creation && committed === undefined) {
          // 在下一个排队的保存开始前撤销副本，并使已捕获的快照丢弃这次创建。
          creation.failed = true;
          rollbackNewProvider(newProviderId);
        }
        const conflict = error instanceof ConfigConflictError;
        if (error instanceof ProjectStorageRootError && get().config.baseDataDir === snapshot.baseDataDir) {
          set((state) => ({ config: { ...state.config, baseDataDir: state.configEditBaseline.baseDataDir as AppConfig['baseDataDir'] } }));
        }
        const message = conflict ? error.message
          : error instanceof ProjectStorageRootError ? error.message
          : error instanceof Error && error.name === 'ConfigCleanupError' ? error.message
          : !hydrated ? '配置尚未完成加载，不能保存设置'
            : committed !== undefined
              ? (!directoriesSynced ? '配置已保存，但目录授权同步失败，请重试' + (unstored.length ? '；API Key 仅本次会话有效' : '')
                : '配置已保存，但凭据存储不可用，API Key 仅本次会话有效')
              : '设置保存失败，当前修改尚未确认持久化';
        rawSet({ configSaveStatus: conflict ? 'conflict' : 'error', configSaveError: message });
        get().showToast(message, 'error');
        throw conflict ? new ConfigConflictError() : new Error(message);
      } finally {
        if (newProviderId && pendingProviderCreations.get(newProviderId) === creation) {
          pendingProviderCreations.delete(newProviderId);
        }
      }
    });
  },

  loadConfig: () => {
    rawSet({ configHydrated: false });
    return enqueue(async () => {
    const starting = get();
    const before = starting.config;
    const beforeOrdinary = configWithoutSecrets(before);
    rawSet({ configHydrated: false });
    let loaded: Awaited<ReturnType<typeof fileService.loadConfigWithSecrets>>;
    try {
      loaded = await fileService.loadConfigWithSecrets({
        allowSecretReadFailure: true,
        normalize: (config) => migrateLegacyGeneralModels(migrateLegacyPerformanceMode({
          ...config as AppConfig, providers: (config as AppConfig).providers ?? {},
        })),
      });
    } catch (error) {
      const message = error instanceof Error && error.name === 'VersionError'
        ? '数据由较新版本软件保存，请使用最新版本重新打开；已阻止覆盖原配置'
        : '设置读取失败，已阻止覆盖原配置；请重试加载';
      rawSet({ configHydrated: false, configSaveStatus: 'error', configSaveError: message });
      get().showToast(message, 'error');
      // eslint-disable-next-line preserve-caught-error -- 原始错误可能含凭据或路径，不保留 cause。
      throw new Error(message);
    }
    const saved = loaded.config as AppConfig | null;
    const cfg = saved
      ? (() => {
          const merged = migrateLegacyGeneralModels({ ...defaultConfig, ...migrateLegacyPerformanceMode(saved as AppConfig) });
          if (merged.comfyRefmodAssets !== undefined) merged.comfyRefmodAssets = normalizeComfyRefmodAssets(merged.comfyRefmodAssets);
          if (merged.uiScale !== undefined) merged.uiScale = normalizeUiScale(merged.uiScale);
          return { ...merged, appearance: restoredAppearance(saved) };
        })()
      : { ...defaultConfig };
    const ordinary = configWithoutSecrets(cfg);
    // 显式重新加载采用磁盘值；加载期间的新编辑单独重放，不能被迟到结果清掉。
    const latest = get();
    const pending = createConfigPatch(beforeOrdinary, configWithoutSecrets(latest.config));
    const merged = applyConfigPatch(ordinary, pending, false) as unknown as AppConfig;
    const unread = loaded.unreadSecrets ?? [];
    const nextSecrets: Record<string, string> = {};
    for (const [id, provider] of Object.entries(merged.providers ?? {})) {
      const edited = latest.configSecretChanges[id] !== starting.configSecretChanges[id];
      const oldProvider = before.providers[id];
      // 版本是持久化协议元数据，不作为渠道编辑字段暴露。
      const sameRef = oldProvider?.apiKeyRef === provider.apiKeyRef
        && Reflect.get(oldProvider ?? {}, 'apiKeyRevision') === Reflect.get(provider, 'apiKeyRevision');
      provider.apiKey = edited ? latest.config.providers[id]?.apiKey ?? ''
        : unread.includes(id) && sameRef ? oldProvider?.apiKey ?? '' : cfg.providers[id]?.apiKey ?? '';
      if (edited && latest.configSecretChanges[id]) nextSecrets[id] = latest.configSecretChanges[id];
    }
    merged.providers = hydrateRunningHubAliases(merged.providers);
    const dirty = pending.length > 0 || Object.keys(nextSecrets).length > 0;
    draftConflict = false;
    rawSet({ config: merged, configHydrated: true, configEditBaseline: ordinary,
      configPersistedBaseline: configWithoutSecrets(loaded.persistedConfig ?? saved),
      configSecretChanges: nextSecrets, configSecretReadErrors: unread, configDirty: dirty,
      configSaveStatus: loaded.cleanupPending ? 'error' : dirty ? 'dirty' : 'idle',
      configSaveError: loaded.cleanupPending ? '设置已保存，但旧渠道凭据清理失败，请重试' : null });
    if (loaded.cleanupPending) get().showToast('设置已加载，但旧渠道凭据仍待清理，请重试保存', 'error');
    syncNodeToolbarMode(merged.nodeToolbarMode);
    syncNodeLabelVisible(merged.nodeLabelVisible);
    syncPerformanceMode(merged.performanceMode);
    void syncUiScale(merged.uiScale);
    setLocale(merged.language);
    if (unread.length || loaded.missingSecrets.length) {
      get().showToast(unread.length ? '部分 API Key 读取失败，已保留原引用，可重试加载；其他设置仍可保存'
        : '部分连接的 API Key 不存在，请在设置中重新填写', 'error');
    }
    try {
      setBaseDataDir(merged.baseDataDir);
      await syncAuthorizedDirectories(merged);
      try {
        await import('../services/billing/volcengineBillingService')
          .then(({ syncBillingStoragePath }) => syncBillingStoragePath(merged));
      } catch (error) {
        get().showToast(t('火山方舟账本目录同步失败：{reason}', { reason: t(getBillingStorageErrorMessage(error)) }), 'error');
      }
    } catch {
      get().showToast('配置已加载，但文件目录授权同步失败', 'error');
    }
    });
  },
  };
};
