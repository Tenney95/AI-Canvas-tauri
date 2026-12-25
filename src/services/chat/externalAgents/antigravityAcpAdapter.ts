import { Channel, invoke } from '@tauri-apps/api/core';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID, supportsExternalAgentModel, type ExternalAgentCollection,
  type ExternalAgentExecutionInput, type ExternalAgentProgress, type ExternalAgentResult,
} from '../../../types/externalAgent';
import { ExternalAgentExecutionError } from './codexAppServerAdapter';
import { getAntigravityAgentStatus } from './externalAgentRegistry';

const SAFE_ANTIGRAVITY_CODE = /^ANTIGRAVITY_[A-Z_]+$/;

function validResult(result: ExternalAgentResult, maxChars: number): boolean {
  return !!result && typeof result.text === 'string' && !!result.text.trim()
    && result.text.length <= maxChars && typeof result.usageKnown === 'boolean'
    && [result.inputTokens, result.outputTokens].every((value) => value === undefined
      || (Number.isSafeInteger(value) && value >= 0))
    && (!result.usageKnown || (result.inputTokens !== undefined && result.outputTokens !== undefined));
}

export async function executeAntigravityAcp(input: ExternalAgentExecutionInput): Promise<ExternalAgentResult> {
  input.signal.throwIfAborted();
  const status = await getAntigravityAgentStatus();
  input.signal.throwIfAborted();
  if (!status.available || !status.executionFingerprint) {
    throw new ExternalAgentExecutionError(status.errorCode ?? 'ANTIGRAVITY_NOT_AVAILABLE', true);
  }
  if (status.executionFingerprint !== input.expectedFingerprint) {
    throw new ExternalAgentExecutionError('ANTIGRAVITY_IDENTITY_CHANGED', true);
  }
  if (!supportsExternalAgentModel(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status.models, input.modelId, input.effort)) {
    const code = status.models.some(({ id }) => id === input.modelId)
      ? 'ANTIGRAVITY_EFFORT_UNSUPPORTED'
      : 'ANTIGRAVITY_MODEL_UNSUPPORTED';
    throw new ExternalAgentExecutionError(code, true);
  }
  const { signal, onProgress, ...request } = input;
  if (request.providerId !== ANTIGRAVITY_EXTERNAL_PROVIDER_ID) {
    throw new ExternalAgentExecutionError('ANTIGRAVITY_PROVIDER_UNSUPPORTED', true);
  }
  const channel = new Channel<ExternalAgentProgress>();
  channel.onmessage = (event) => {
    if (event.invocationId === request.invocationId && !signal.aborted) {
      try { onProgress?.(event); } catch { /* 展示观察者不能影响执行及取消。 */ }
    }
  };
  const cancel = () => { void invoke('antigravity_runtime_cancel', { invocationId: request.invocationId }).catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const result = await invoke<ExternalAgentResult>('antigravity_runtime_start', { request, onProgress: channel });
    signal.throwIfAborted();
    if (!validResult(result, input.maxOutputChars)) throw new ExternalAgentExecutionError('ANTIGRAVITY_RESULT_INVALID');
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ExternalAgentExecutionError) throw error;
    // 仅回查同 invocation 的最终回执，绝不重投可能已经计费的 turn。
    const receipt = await invoke<ExternalAgentCollection>('antigravity_runtime_collect', { invocationId: request.invocationId }).catch(() => null);
    if (receipt?.invocationId === request.invocationId && receipt.status === 'completed'
      && receipt.result && validResult(receipt.result, input.maxOutputChars)) return receipt.result;
    // 仅信任原生账号及模型预检在登记本轮前返回的错误。
    if ((!receipt || (receipt.invocationId === request.invocationId && receipt.status === 'unknown'
      && receipt.turnSubmitted === undefined)) && typeof error === 'string'
      && /^ANTIGRAVITY_(?:ACCOUNT_REQUIRED|AUTH_FAILED|OAUTH_(?:DENIED|CLIENT|BUSY)|MODEL_UNSUPPORTED|EFFORT_UNSUPPORTED|MODEL_CATALOG_UNAVAILABLE|CHAT_SESSION_LOST)$/.test(error)) {
      throw new ExternalAgentExecutionError(error, true);
    }
    const code = receipt?.errorCode
      ?? (typeof error === 'string' && SAFE_ANTIGRAVITY_CODE.test(error) ? error : 'ANTIGRAVITY_RESULT_UNKNOWN');
    const knownNotStarted = receipt?.invocationId === request.invocationId
      && (receipt.status === 'failed' || receipt.status === 'cancelled') && receipt.turnSubmitted === false;
    throw new ExternalAgentExecutionError(code, knownNotStarted);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
