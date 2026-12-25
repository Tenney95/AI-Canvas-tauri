import { invoke } from '@tauri-apps/api/core';
import { isTauriEnv } from '../../fs/core';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID, CODEX_EXTERNAL_PROVIDER_ID, isExternalAgentEffort,
  type ExternalAgentCapabilities, type ExternalAgentDescriptor, type ExternalAgentModel,
  type ExternalAgentProviderId, type ExternalAgentStatus,
} from '../../../types/externalAgent';

export const CODEX_EXTERNAL_CAPABILITIES: ExternalAgentCapabilities = Object.freeze({
  oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
  resume: false, fork: false, inheritsParentContext: false, hostTools: false,
});

export const ANTIGRAVITY_EXTERNAL_CAPABILITIES: ExternalAgentCapabilities = Object.freeze({
  oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
  resume: false, fork: false, inheritsParentContext: false, hostTools: false,
});

export function unavailableExternalAgentStatus(errorCode = 'CODEX_DESKTOP_REQUIRED'): ExternalAgentStatus {
  return { providerId: CODEX_EXTERNAL_PROVIDER_ID, registered: false, enabled: false,
    configured: false, compatible: false, available: false, version: null,
    executionFingerprint: null, activeRuns: 0, capabilities: CODEX_EXTERNAL_CAPABILITIES,
    models: [], errorCode };
}

export function unavailableAntigravityAgentStatus(errorCode = 'ANTIGRAVITY_DESKTOP_REQUIRED'): ExternalAgentStatus {
  return { providerId: ANTIGRAVITY_EXTERNAL_PROVIDER_ID, registered: false, enabled: false,
    configured: false, compatible: false, available: false, version: null,
    executionFingerprint: null, activeRuns: 0, capabilities: ANTIGRAVITY_EXTERNAL_CAPABILITIES,
    models: [], errorCode };
}

let codexDescriptor: ExternalAgentDescriptor | null = null;
let antigravityDescriptor: ExternalAgentDescriptor | null = null;
let publicCatalog: ExternalAgentDescriptor[] = [];
const catalogListeners = new Set<() => void>();
let readSequence = 0;
let antigravityReadSequence = 0;
let pendingCatalog: Promise<ExternalAgentStatus> | undefined;
let pendingAntigravityCatalog: Promise<ExternalAgentStatus> | undefined;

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
  const next: ExternalAgentDescriptor[] = [
    ...(codexDescriptor ? [codexDescriptor] : []),
    ...(antigravityDescriptor ? [antigravityDescriptor] : []),
  ];
  if (JSON.stringify(next) !== JSON.stringify(publicCatalog)) {
    publicCatalog = next;
    catalogListeners.forEach((listener) => listener());
  }
}

function rememberStatus(status: ExternalAgentStatus): ExternalAgentStatus {
  // 登记、停用或切换账号后，旧查询即使迟到也不能重新发布上一个身份。
  readSequence += 1;
  pendingCatalog = undefined;
  codexDescriptor = {
    id: CODEX_EXTERNAL_PROVIDER_ID, name: 'Codex App Server', available: status.available,
    ...(status.authMode ? { authMode: status.authMode } : {}),
    executionFingerprint: status.executionFingerprint,
    models: status.models.map((model) => publicModel(CODEX_EXTERNAL_PROVIDER_ID, model)),
    ...(status.modelCatalogError && /^CODEX_[A-Z_]{1,64}$/.test(status.modelCatalogError)
      ? { modelCatalogError: status.modelCatalogError } : {}),
    capabilities: { ...CODEX_EXTERNAL_CAPABILITIES }, ...(status.errorCode ? { errorCode: status.errorCode } : {}),
  };
  publishCatalog();
  return status;
}

function rememberAntigravityStatus(status: ExternalAgentStatus): ExternalAgentStatus {
  antigravityReadSequence += 1;
  pendingAntigravityCatalog = undefined;
  antigravityDescriptor = {
    id: ANTIGRAVITY_EXTERNAL_PROVIDER_ID, name: 'Antigravity ACP', available: status.available,
    ...(status.authMode ? { authMode: status.authMode } : {}),
    executionFingerprint: status.executionFingerprint,
    models: (status.models ?? []).map((model) => publicModel(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, model)),
    ...(status.modelCatalogError && /^ANTIGRAVITY_[A-Z_]{1,64}$/.test(status.modelCatalogError)
      ? { modelCatalogError: status.modelCatalogError } : {}),
    capabilities: { ...ANTIGRAVITY_EXTERNAL_CAPABILITIES }, ...(status.errorCode ? { errorCode: status.errorCode } : {}),
  };
  publishCatalog();
  return status;
}

/** 仅主窗口快照装配使用；返回副本，绝不携带凭据、安装路径或运行句柄。 */
export function readExternalAgentCatalog(): ExternalAgentDescriptor[] {
  return structuredClone(publicCatalog);
}

async function queryStatus(refreshModels: boolean, catalogOnly: boolean): Promise<ExternalAgentStatus> {
  const sequence = ++readSequence;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = !isTauriEnv() ? Promise.resolve(unavailableExternalAgentStatus())
      : refreshModels ? invoke<ExternalAgentStatus>('codex_runtime_status', { refreshModels: true })
        : invoke<ExternalAgentStatus>('codex_runtime_status');
    // 原生发现限时 12 秒，额外留出排队与程序核验时间，在独立窗 30 秒等待到期前解锁。
    const status = catalogOnly ? await Promise.race([query, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('CODEX_MODEL_CATALOG_TIMEOUT')), 20_000);
    })]) : await query;
    if (sequence === readSequence) rememberStatus(status);
    return status;
  } catch (error) {
    if (!catalogOnly && sequence === readSequence) rememberStatus(unavailableExternalAgentStatus('CODEX_STATE_UNAVAILABLE'));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function queryAntigravityStatus(refreshModels: boolean, catalogOnly: boolean): Promise<ExternalAgentStatus> {
  const sequence = ++antigravityReadSequence;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = !isTauriEnv() ? Promise.resolve(unavailableAntigravityAgentStatus())
      : refreshModels ? invoke<ExternalAgentStatus>('antigravity_runtime_status', { refreshModels: true })
        : invoke<ExternalAgentStatus>('antigravity_runtime_status');
    const status = catalogOnly ? await Promise.race([query, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ANTIGRAVITY_MODEL_CATALOG_TIMEOUT')), 25_000);
    })]) : await query;
    if (sequence === antigravityReadSequence) rememberAntigravityStatus(status);
    return status;
  } catch (error) {
    if (!catalogOnly && sequence === antigravityReadSequence) {
      rememberAntigravityStatus(unavailableAntigravityAgentStatus('ANTIGRAVITY_STATE_UNAVAILABLE'));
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

export function getExternalAgentStatusByProvider(
  providerId: ExternalAgentProviderId,
  refreshModels = false,
): Promise<ExternalAgentStatus> {
  return providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID
    ? getAntigravityAgentStatus(refreshModels)
    : getExternalAgentStatus(refreshModels);
}

export async function getExternalAgentCatalog(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  if (!pendingCatalog || refreshModels) pendingCatalog = queryStatus(refreshModels, true);
  const request = pendingCatalog;
  try {
    await request;
    return readExternalAgentCatalog();
  } finally {
    if (pendingCatalog === request) pendingCatalog = undefined;
  }
}

export async function getAntigravityAgentCatalog(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  if (!pendingAntigravityCatalog || refreshModels) pendingAntigravityCatalog = queryAntigravityStatus(refreshModels, true);
  const request = pendingAntigravityCatalog;
  try {
    await request;
    return readExternalAgentCatalog();
  } finally {
    if (pendingAntigravityCatalog === request) pendingAntigravityCatalog = undefined;
  }
}

/** 刷新全部外部执行器公开目录；任一执行器失败时不阻塞另一执行器展示。 */
export async function getAllExternalAgentCatalogs(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  const [codexResult, antigravityResult] = await Promise.allSettled([
    getExternalAgentCatalog(refreshModels),
    getAntigravityAgentCatalog(refreshModels),
  ]);
  if (codexResult.status === 'rejected' && antigravityResult.status === 'rejected') {
    throw codexResult.reason;
  }
  return readExternalAgentCatalog();
}

export async function registerCodexRuntime(autoDetect = false): Promise<ExternalAgentStatus> {
  const status = autoDetect
    ? await invoke<ExternalAgentStatus>('codex_runtime_register', { autoDetect: true })
    : await invoke<ExternalAgentStatus>('codex_runtime_register');
  return rememberStatus(status);
}

export async function updateCodexAccount(
  action: 'login' | 'cancel' | 'disconnect' | 'useApiKey' | 'useChatgpt',
): Promise<ExternalAgentStatus> {
  const status = await invoke<ExternalAgentStatus>('codex_runtime_account', { action });
  // 取消回执可能晚于登录结果，不用它覆盖当前目录。
  return action === 'cancel' ? status : rememberStatus(status);
}

export async function configureCodexRuntime(enabled: boolean): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('codex_runtime_configure', { enabled }).then(rememberStatus);
}

export async function removeCodexRuntime(): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('codex_runtime_remove').then(rememberStatus);
}

export async function registerAntigravityRuntime(autoDetect = false): Promise<ExternalAgentStatus> {
  const status = autoDetect
    ? await invoke<ExternalAgentStatus>('antigravity_runtime_register', { autoDetect: true })
    : await invoke<ExternalAgentStatus>('antigravity_runtime_register');
  return rememberAntigravityStatus(status);
}

export async function updateAntigravityAccount(
  action: 'login' | 'cancel' | 'disconnect' | 'useApiKey' | 'useGoogle',
): Promise<ExternalAgentStatus> {
  const status = await invoke<ExternalAgentStatus>('antigravity_runtime_account', { action });
  // 取消回执可能晚于登录结果，不用它覆盖当前目录。
  return action === 'cancel' ? status : rememberAntigravityStatus(status);
}

export async function configureAntigravityRuntime(enabled: boolean): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('antigravity_runtime_configure', { enabled }).then(rememberAntigravityStatus);
}

export async function removeAntigravityRuntime(): Promise<ExternalAgentStatus> {
  return invoke<ExternalAgentStatus>('antigravity_runtime_remove').then(rememberAntigravityStatus);
}
