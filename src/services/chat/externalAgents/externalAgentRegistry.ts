import { invoke } from '@tauri-apps/api/core';
import { isTauriEnv } from '../../fs/core';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
  CODEX_EXTERNAL_PROVIDER_ID,
  EXTERNAL_AGENT_PROVIDER_IDS,
  GENERIC_EXTERNAL_AGENT_PROVIDER_IDS,
  getExternalAgentMetadata,
  isExternalAgentEffort,
  type ExternalAgentCapabilities,
  type ExternalAgentDescriptor,
  type ExternalAgentModel,
  type ExternalAgentProviderId,
  type ExternalAgentStatus,
  type GenericExternalAgentProviderId,
} from '../../../types/externalAgent';

export const CODEX_EXTERNAL_CAPABILITIES: ExternalAgentCapabilities = Object.freeze({
  oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
  resume: false, fork: false, inheritsParentContext: false, hostTools: false,
});

export const ANTIGRAVITY_EXTERNAL_CAPABILITIES: ExternalAgentCapabilities = Object.freeze({
  oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
  resume: false, fork: false, inheritsParentContext: false, hostTools: false,
});

export const GENERIC_EXTERNAL_CAPABILITIES: ExternalAgentCapabilities = Object.freeze({
  oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
  resume: false, fork: false, inheritsParentContext: false, hostTools: false,
});

export function unavailableExternalAgentStatus(errorCode = 'CODEX_DESKTOP_REQUIRED'): ExternalAgentStatus {
  return {
    providerId: CODEX_EXTERNAL_PROVIDER_ID, registered: false, enabled: false,
    configured: false, compatible: false, available: false, version: null,
    executionFingerprint: null, activeRuns: 0, capabilities: CODEX_EXTERNAL_CAPABILITIES,
    models: [], errorCode,
  };
}

export function unavailableAntigravityAgentStatus(errorCode = 'ANTIGRAVITY_DESKTOP_REQUIRED'): ExternalAgentStatus {
  return {
    providerId: ANTIGRAVITY_EXTERNAL_PROVIDER_ID, registered: false, enabled: false,
    configured: false, compatible: false, available: false, version: null,
    executionFingerprint: null, activeRuns: 0, capabilities: ANTIGRAVITY_EXTERNAL_CAPABILITIES,
    models: [], errorCode,
  };
}

export function unavailableGenericExternalAgentStatus(
  providerId: GenericExternalAgentProviderId,
  errorCode = 'EXTERNAL_AGENT_DESKTOP_REQUIRED',
): ExternalAgentStatus {
  return {
    providerId, authMode: 'cli', registered: false, enabled: false,
    configured: false, compatible: false, available: false, version: null,
    executionFingerprint: null, activeRuns: 0, capabilities: GENERIC_EXTERNAL_CAPABILITIES,
    models: [], errorCode,
  };
}

const descriptors = new Map<ExternalAgentProviderId, ExternalAgentDescriptor>();
let publicCatalog: ExternalAgentDescriptor[] = [];
const catalogListeners = new Set<() => void>();
const readSequences = new Map<ExternalAgentProviderId, number>();
const pendingCatalogs = new Map<ExternalAgentProviderId, Promise<ExternalAgentStatus>>();

function nextSequence(providerId: ExternalAgentProviderId): number {
  const next = (readSequences.get(providerId) ?? 0) + 1;
  readSequences.set(providerId, next);
  return next;
}

/** React 只读快照，只有公开数据变化时才替换引用。跨窗口或可写消费者使用 readExternalAgentCatalog。 */
export function getExternalAgentCatalogSnapshot(): ExternalAgentDescriptor[] {
  return publicCatalog;
}

export function subscribeExternalAgentCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => { catalogListeners.delete(listener); };
}

function publicModel(providerId: ExternalAgentProviderId, model: ExternalAgentModel): ExternalAgentModel {
  const { id, name, reasoningEfforts, defaultReasoningEffort, isDefault } = model;
  const result: ExternalAgentModel = { id, name };
  if (Array.isArray(reasoningEfforts)) {
    result.reasoningEfforts = reasoningEfforts.filter((effort) => isExternalAgentEffort(providerId, effort));
  }
  if (defaultReasoningEffort && result.reasoningEfforts?.includes(defaultReasoningEffort)) {
    result.defaultReasoningEffort = defaultReasoningEffort;
  }
  if (typeof isDefault === 'boolean') result.isDefault = isDefault;
  return result;
}

function publishCatalog() {
  const next: ExternalAgentDescriptor[] = [];
  for (const id of EXTERNAL_AGENT_PROVIDER_IDS) {
    const entry = descriptors.get(id);
    if (entry) next.push(entry);
  }
  if (JSON.stringify(next) !== JSON.stringify(publicCatalog)) {
    publicCatalog = next;
    catalogListeners.forEach((listener) => listener());
  }
}

function catalogErrorPattern(providerId: ExternalAgentProviderId): RegExp {
  if (providerId === CODEX_EXTERNAL_PROVIDER_ID) return /^CODEX_[A-Z_]{1,64}$/;
  if (providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID) return /^ANTIGRAVITY_[A-Z_]{1,64}$/;
  return /^EXTERNAL_AGENT_[A-Z0-9_]{1,64}$/;
}

function capabilitiesFor(providerId: ExternalAgentProviderId): ExternalAgentCapabilities {
  if (providerId === CODEX_EXTERNAL_PROVIDER_ID) return { ...CODEX_EXTERNAL_CAPABILITIES };
  if (providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID) return { ...ANTIGRAVITY_EXTERNAL_CAPABILITIES };
  return { ...GENERIC_EXTERNAL_CAPABILITIES };
}

function rememberProviderStatus(
  providerId: ExternalAgentProviderId,
  status: ExternalAgentStatus,
): ExternalAgentStatus {
  // 登记、停用或切换账号后，旧查询即使迟到也不能重新发布上一个身份。
  nextSequence(providerId);
  pendingCatalogs.delete(providerId);
  const metadata = getExternalAgentMetadata(providerId);
  descriptors.set(providerId, {
    id: providerId,
    name: metadata.name,
    available: status.available,
    ...(status.authMode ? { authMode: status.authMode } : {}),
    executionFingerprint: status.executionFingerprint,
    models: (status.models ?? []).map((model) => publicModel(providerId, model)),
    ...(status.modelCatalogError && catalogErrorPattern(providerId).test(status.modelCatalogError)
      ? { modelCatalogError: status.modelCatalogError } : {}),
    capabilities: capabilitiesFor(providerId),
    ...(status.errorCode ? { errorCode: status.errorCode } : {}),
  });
  publishCatalog();
  return status;
}

function isMissingNativeCommandError(error: unknown): boolean {
  const text = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  return /Command\s+external_agent_runtime_\w+\s+not\s+found|unknown\s+command/i.test(text);
}

/** 仅主窗口快照装配使用；返回副本，绝不携带凭据、安装路径或运行句柄。 */
export function readExternalAgentCatalog(): ExternalAgentDescriptor[] {
  return structuredClone(publicCatalog);
}

async function queryStatus(refreshModels: boolean, catalogOnly: boolean): Promise<ExternalAgentStatus> {
  const sequence = nextSequence(CODEX_EXTERNAL_PROVIDER_ID);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = !isTauriEnv() ? Promise.resolve(unavailableExternalAgentStatus())
      : refreshModels ? invoke<ExternalAgentStatus>('codex_runtime_status', { refreshModels: true })
        : invoke<ExternalAgentStatus>('codex_runtime_status');
    // 原生发现限时 12 秒，额外留出排队与程序核验时间，在独立窗 30 秒等待到期前解锁。
    const status = catalogOnly ? await Promise.race([query, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('CODEX_MODEL_CATALOG_TIMEOUT')), 20_000);
    })]) : await query;
    if (sequence === readSequences.get(CODEX_EXTERNAL_PROVIDER_ID)) {
      rememberProviderStatus(CODEX_EXTERNAL_PROVIDER_ID, status);
    }
    return status;
  } catch (error) {
    if (!catalogOnly && sequence === readSequences.get(CODEX_EXTERNAL_PROVIDER_ID)) {
      rememberProviderStatus(CODEX_EXTERNAL_PROVIDER_ID, unavailableExternalAgentStatus('CODEX_STATE_UNAVAILABLE'));
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function queryAntigravityStatus(refreshModels: boolean, catalogOnly: boolean): Promise<ExternalAgentStatus> {
  const sequence = nextSequence(ANTIGRAVITY_EXTERNAL_PROVIDER_ID);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = !isTauriEnv() ? Promise.resolve(unavailableAntigravityAgentStatus())
      : refreshModels ? invoke<ExternalAgentStatus>('antigravity_runtime_status', { refreshModels: true })
        : invoke<ExternalAgentStatus>('antigravity_runtime_status');
    const status = catalogOnly ? await Promise.race([query, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ANTIGRAVITY_MODEL_CATALOG_TIMEOUT')), 25_000);
    })]) : await query;
    if (sequence === readSequences.get(ANTIGRAVITY_EXTERNAL_PROVIDER_ID)) {
      rememberProviderStatus(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status);
    }
    return status;
  } catch (error) {
    if (!catalogOnly && sequence === readSequences.get(ANTIGRAVITY_EXTERNAL_PROVIDER_ID)) {
      rememberProviderStatus(
        ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
        unavailableAntigravityAgentStatus('ANTIGRAVITY_STATE_UNAVAILABLE'),
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function queryGenericStatus(
  providerId: GenericExternalAgentProviderId,
  refreshModels: boolean,
  catalogOnly: boolean,
): Promise<ExternalAgentStatus> {
  const sequence = nextSequence(providerId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = !isTauriEnv()
      ? Promise.resolve(unavailableGenericExternalAgentStatus(providerId))
      : invoke<ExternalAgentStatus>(
        'external_agent_runtime_status',
        refreshModels ? { providerId, refreshModels: true } : { providerId },
      );
    const status = catalogOnly ? await Promise.race([query, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('EXTERNAL_AGENT_MODEL_CATALOG_TIMEOUT')), 25_000);
    })]) : await query;
    if (sequence === readSequences.get(providerId)) {
      rememberProviderStatus(providerId, status);
    }
    return status;
  } catch (error) {
    if (isMissingNativeCommandError(error)) {
      const pending = unavailableGenericExternalAgentStatus(providerId, 'EXTERNAL_AGENT_RUNTIME_PENDING');
      if (sequence === readSequences.get(providerId)) rememberProviderStatus(providerId, pending);
      return pending;
    }
    if (!catalogOnly && sequence === readSequences.get(providerId)) {
      rememberProviderStatus(
        providerId,
        unavailableGenericExternalAgentStatus(providerId, 'EXTERNAL_AGENT_STATE_UNAVAILABLE'),
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 发送前的身份校验始终实时查询，不与菜单共享在途结果。 */
export function getExternalAgentStatus(refreshModels = false): Promise<ExternalAgentStatus> {
  return queryStatus(refreshModels, false);
}

export function getAntigravityAgentStatus(refreshModels = false): Promise<ExternalAgentStatus> {
  return queryAntigravityStatus(refreshModels, false);
}

export function getGenericExternalAgentStatus(
  providerId: GenericExternalAgentProviderId,
  refreshModels = false,
): Promise<ExternalAgentStatus> {
  return queryGenericStatus(providerId, refreshModels, false);
}

export function getExternalAgentStatusByProvider(
  providerId: ExternalAgentProviderId,
  refreshModels = false,
): Promise<ExternalAgentStatus> {
  if (providerId === CODEX_EXTERNAL_PROVIDER_ID) return getExternalAgentStatus(refreshModels);
  if (providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID) return getAntigravityAgentStatus(refreshModels);
  return getGenericExternalAgentStatus(providerId, refreshModels);
}

export async function getExternalAgentCatalog(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  let request = pendingCatalogs.get(CODEX_EXTERNAL_PROVIDER_ID);
  if (!request || refreshModels) {
    request = queryStatus(refreshModels, true);
    pendingCatalogs.set(CODEX_EXTERNAL_PROVIDER_ID, request);
  }
  try {
    await request;
    return readExternalAgentCatalog();
  } finally {
    if (pendingCatalogs.get(CODEX_EXTERNAL_PROVIDER_ID) === request) {
      pendingCatalogs.delete(CODEX_EXTERNAL_PROVIDER_ID);
    }
  }
}

export async function getAntigravityAgentCatalog(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  let request = pendingCatalogs.get(ANTIGRAVITY_EXTERNAL_PROVIDER_ID);
  if (!request || refreshModels) {
    request = queryAntigravityStatus(refreshModels, true);
    pendingCatalogs.set(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, request);
  }
  try {
    await request;
    return readExternalAgentCatalog();
  } finally {
    if (pendingCatalogs.get(ANTIGRAVITY_EXTERNAL_PROVIDER_ID) === request) {
      pendingCatalogs.delete(ANTIGRAVITY_EXTERNAL_PROVIDER_ID);
    }
  }
}

export async function getGenericExternalAgentCatalog(
  providerId: GenericExternalAgentProviderId,
  refreshModels = false,
): Promise<ExternalAgentDescriptor[]> {
  let request = pendingCatalogs.get(providerId);
  if (!request || refreshModels) {
    request = queryGenericStatus(providerId, refreshModels, true);
    pendingCatalogs.set(providerId, request);
  }
  try {
    await request;
    return readExternalAgentCatalog();
  } finally {
    if (pendingCatalogs.get(providerId) === request) {
      pendingCatalogs.delete(providerId);
    }
  }
}

export function getExternalAgentCatalogByProvider(
  providerId: ExternalAgentProviderId,
  refreshModels = false,
): Promise<ExternalAgentDescriptor[]> {
  if (providerId === CODEX_EXTERNAL_PROVIDER_ID) return getExternalAgentCatalog(refreshModels);
  if (providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID) return getAntigravityAgentCatalog(refreshModels);
  return getGenericExternalAgentCatalog(providerId, refreshModels);
}

/** 刷新全部外部执行器公开目录；任一执行器失败时不阻塞其他执行器展示。 */
export async function getAllExternalAgentCatalogs(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  const results = await Promise.allSettled([
    getExternalAgentCatalog(refreshModels),
    getAntigravityAgentCatalog(refreshModels),
    ...GENERIC_EXTERNAL_AGENT_PROVIDER_IDS.map((providerId) => getGenericExternalAgentCatalog(providerId, refreshModels)),
  ]);
  if (results.every((result) => result.status === 'rejected')) {
    const first = results[0] as PromiseRejectedResult;
    throw first.reason;
  }
  return readExternalAgentCatalog();
}

export async function registerCodexRuntime(autoDetect = false): Promise<ExternalAgentStatus> {
  const status = autoDetect
    ? await invoke<ExternalAgentStatus>('codex_runtime_register', { autoDetect: true })
    : await invoke<ExternalAgentStatus>('codex_runtime_register');
  return rememberProviderStatus(CODEX_EXTERNAL_PROVIDER_ID, status);
}

export async function updateCodexAccount(
  action: 'login' | 'cancel' | 'disconnect' | 'useApiKey' | 'useChatgpt',
): Promise<ExternalAgentStatus> {
  const status = await invoke<ExternalAgentStatus>('codex_runtime_account', { action });
  // 取消回执可能晚于登录结果，不用它覆盖当前目录。
  return action === 'cancel' ? status : rememberProviderStatus(CODEX_EXTERNAL_PROVIDER_ID, status);
}

export async function configureCodexRuntime(enabled: boolean): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('codex_runtime_configure', { enabled })
    .then((status) => rememberProviderStatus(CODEX_EXTERNAL_PROVIDER_ID, status));
}

export async function removeCodexRuntime(): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('codex_runtime_remove')
    .then((status) => rememberProviderStatus(CODEX_EXTERNAL_PROVIDER_ID, status));
}

export async function registerAntigravityRuntime(autoDetect = false): Promise<ExternalAgentStatus> {
  const status = autoDetect
    ? await invoke<ExternalAgentStatus>('antigravity_runtime_register', { autoDetect: true })
    : await invoke<ExternalAgentStatus>('antigravity_runtime_register');
  return rememberProviderStatus(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status);
}

export async function updateAntigravityAccount(
  action: 'login' | 'cancel' | 'disconnect' | 'useApiKey' | 'useGoogle',
): Promise<ExternalAgentStatus> {
  const status = await invoke<ExternalAgentStatus>('antigravity_runtime_account', { action });
  // 取消回执可能晚于登录结果，不用它覆盖当前目录。
  return action === 'cancel' ? status : rememberProviderStatus(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status);
}

export async function configureAntigravityRuntime(enabled: boolean): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('antigravity_runtime_configure', { enabled })
    .then((status) => rememberProviderStatus(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status));
}

export async function removeAntigravityRuntime(): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('antigravity_runtime_remove')
    .then((status) => rememberProviderStatus(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status));
}

export async function registerExternalAgentRuntime(
  providerId: GenericExternalAgentProviderId,
  autoDetect = false,
): Promise<ExternalAgentStatus> {
  try {
    const status = await invoke<ExternalAgentStatus>(
      'external_agent_runtime_register',
      autoDetect ? { providerId, autoDetect: true } : { providerId },
    );
    return rememberProviderStatus(providerId, status);
  } catch (error) {
    if (isMissingNativeCommandError(error)) {
      throw new Error('EXTERNAL_AGENT_RUNTIME_PENDING', { cause: error });
    }
    throw error;
  }
}

export async function configureExternalAgentRuntime(
  providerId: GenericExternalAgentProviderId,
  enabled: boolean,
): Promise<ExternalAgentStatus> {
  try {
    const status = await invoke<ExternalAgentStatus>('external_agent_runtime_configure', { providerId, enabled });
    return rememberProviderStatus(providerId, status);
  } catch (error) {
    if (isMissingNativeCommandError(error)) {
      throw new Error('EXTERNAL_AGENT_RUNTIME_PENDING', { cause: error });
    }
    throw error;
  }
}

export async function removeExternalAgentRuntime(
  providerId: GenericExternalAgentProviderId,
): Promise<ExternalAgentStatus> {
  try {
    const status = await invoke<ExternalAgentStatus>('external_agent_runtime_remove', { providerId });
    return rememberProviderStatus(providerId, status);
  } catch (error) {
    if (isMissingNativeCommandError(error)) {
      throw new Error('EXTERNAL_AGENT_RUNTIME_PENDING', { cause: error });
    }
    throw error;
  }
}
