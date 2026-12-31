import { Channel, invoke } from '@tauri-apps/api/core';
import {
  isGenericExternalAgentProviderId,
  supportsExternalAgentModel,
  type ExternalAgentCollection,
  type ExternalAgentExecutionInput,
  type ExternalAgentProgress,
  type ExternalAgentResult,
} from '../../../types/externalAgent';
import { ExternalAgentExecutionError } from './codexAppServerAdapter';
import { getGenericExternalAgentStatus } from './externalAgentRegistry';

const SAFE_EXTERNAL_AGENT_CODE = /^(?:EXTERNAL_AGENT|WORKSPACE)_[A-Z0-9_]{1,64}$/;

function validResult(result: ExternalAgentResult, maxOutputChars: number): boolean {
  return typeof result?.text === 'string' && result.text.trim().length > 0 && result.text.length <= maxOutputChars
    && typeof result.usageKnown === 'boolean'
    && (!result.usageKnown || (result.inputTokens !== undefined && result.outputTokens !== undefined));
}

export async function executeGenericExternalAgent(input: ExternalAgentExecutionInput): Promise<ExternalAgentResult> {
  input.signal.throwIfAborted();
  if (!isGenericExternalAgentProviderId(input.providerId)) {
    throw new ExternalAgentExecutionError('EXTERNAL_AGENT_PROVIDER_UNSUPPORTED', true);
  }
  const status = await getGenericExternalAgentStatus(input.providerId);
  input.signal.throwIfAborted();
  if (!status.available || !status.executionFingerprint) {
    throw new ExternalAgentExecutionError(status.errorCode ?? 'EXTERNAL_AGENT_NOT_AVAILABLE', true);
  }
  if (status.executionFingerprint !== input.expectedFingerprint) {
    throw new ExternalAgentExecutionError('EXTERNAL_AGENT_IDENTITY_CHANGED', true);
  }
  if (!supportsExternalAgentModel(input.providerId, status.models, input.modelId, input.effort)) {
    const code = status.models.some(({ id }) => id === input.modelId)
      ? 'EXTERNAL_AGENT_EFFORT_UNSUPPORTED'
      : 'EXTERNAL_AGENT_MODEL_UNSUPPORTED';
    throw new ExternalAgentExecutionError(code, true);
  }
  const { signal, onProgress, ...request } = input;
  const channel = new Channel<ExternalAgentProgress>();
  channel.onmessage = (event) => {
    if (event.invocationId === request.invocationId && !signal.aborted) {
      try { onProgress?.(event); } catch { /* 展示观察者不能影响执行及取消。 */ }
    }
  };
  const cancel = () => {
    void invoke('external_agent_runtime_cancel', {
      providerId: request.providerId,
      invocationId: request.invocationId,
    }).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const result = await invoke<ExternalAgentResult>('external_agent_runtime_start', { request, onProgress: channel });
    signal.throwIfAborted();
    if (!validResult(result, input.maxOutputChars)) {
      throw new ExternalAgentExecutionError('EXTERNAL_AGENT_RESULT_INVALID');
    }
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ExternalAgentExecutionError) throw error;
    // 仅回查同 invocation 的最终回执，绝不重投可能已经触发的外部请求。
    const receipt = await invoke<ExternalAgentCollection>('external_agent_runtime_collect', {
      providerId: request.providerId,
      invocationId: request.invocationId,
    }).catch(() => undefined);
    signal.throwIfAborted();
    if (receipt?.invocationId === request.invocationId && receipt.status === 'completed'
      && receipt.result && validResult(receipt.result, input.maxOutputChars)) {
      return receipt.result;
    }
    const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
    const code = receipt?.errorCode && SAFE_EXTERNAL_AGENT_CODE.test(receipt.errorCode) ? receipt.errorCode
      : SAFE_EXTERNAL_AGENT_CODE.test(raw) ? raw : 'EXTERNAL_AGENT_RESULT_UNKNOWN';
    throw new ExternalAgentExecutionError(code, receipt?.turnSubmitted === false, { cause: error });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
