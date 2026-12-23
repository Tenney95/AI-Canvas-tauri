import { invoke } from '@tauri-apps/api/core';
import { isTauriEnv } from '../../fs/core';
import {
  CODEX_EXTERNAL_PROVIDER_ID, isCodexEffort, type ExternalAgentCapabilities, type ExternalAgentDescriptor,
  type ExternalAgentModel, type ExternalAgentStatus,
} from '../../../types/externalAgent';

export const CODEX_EXTERNAL_CAPABILITIES: ExternalAgentCapabilities = Object.freeze({
  oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
  resume: false, fork: false, inheritsParentContext: false, hostTools: false,
});

export function unavailableExternalAgentStatus(errorCode = 'CODEX_DESKTOP_REQUIRED'): ExternalAgentStatus {
  return { providerId: CODEX_EXTERNAL_PROVIDER_ID, registered: false, enabled: false,
    configured: false, compatible: false, available: false, version: null,
    executionFingerprint: null, activeRuns: 0, capabilities: CODEX_EXTERNAL_CAPABILITIES,
    models: [], errorCode };
}

let publicCatalog: ExternalAgentDescriptor[] = [];

function publicModel(model: ExternalAgentModel): ExternalAgentModel {
  const { id, name, reasoningEfforts, defaultReasoningEffort, isDefault } = model;
  const result: ExternalAgentModel = { id, name };
  if (Array.isArray(reasoningEfforts)) result.reasoningEfforts = reasoningEfforts.filter(isCodexEffort);
  if (defaultReasoningEffort && result.reasoningEfforts?.includes(defaultReasoningEffort)) {
    result.defaultReasoningEffort = defaultReasoningEffort;
  }
  if (typeof isDefault === 'boolean') result.isDefault = isDefault;
  return result;
}

function rememberStatus(status: ExternalAgentStatus): ExternalAgentStatus {
  publicCatalog = [{ id: CODEX_EXTERNAL_PROVIDER_ID, name: 'Codex App Server', available: status.available,
    ...(status.authMode ? { authMode: status.authMode } : {}),
    executionFingerprint: status.executionFingerprint, models: status.models.map(publicModel),
    ...(status.modelCatalogError && /^CODEX_[A-Z_]{1,64}$/.test(status.modelCatalogError)
      ? { modelCatalogError: status.modelCatalogError } : {}),
    capabilities: { ...CODEX_EXTERNAL_CAPABILITIES }, ...(status.errorCode ? { errorCode: status.errorCode } : {}) }];
  return status;
}

/** 仅主窗口快照装配使用；返回副本，绝不携带凭据、安装路径或运行句柄。 */
export function readExternalAgentCatalog(): ExternalAgentDescriptor[] {
  return structuredClone(publicCatalog);
}

/** 只有主窗口调用原生命令。独立窗口使用主窗口快照中的脱敏目录。 */
export async function getExternalAgentStatus(refreshModels = false): Promise<ExternalAgentStatus> {
  if (!isTauriEnv()) return rememberStatus(unavailableExternalAgentStatus());
  try {
    const status = refreshModels
      ? await invoke<ExternalAgentStatus>('codex_runtime_status', { refreshModels: true })
      : await invoke<ExternalAgentStatus>('codex_runtime_status');
    return rememberStatus(status);
  } catch (error) { rememberStatus(unavailableExternalAgentStatus('CODEX_STATE_UNAVAILABLE')); throw error; }
}

export async function getExternalAgentCatalog(refreshModels = false): Promise<ExternalAgentDescriptor[]> {
  await getExternalAgentStatus(refreshModels);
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
