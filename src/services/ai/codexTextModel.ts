import type { ModelGroup, ModelOption } from '../../types';
import {
  CODEX_EXTERNAL_PROVIDER_ID, isCodexEffort, supportsCodexModel, type ExternalAgentDescriptor, type ExternalAgentModel,
} from '../../types/externalAgent';

/** 只接受业务层提供的目标。无稳定项目或对象时不复用线程。 */
export interface CodexTextScope {
  projectId: string | null;
  nodeId?: string;
  objectType?: string;
  objectId?: string;
}

interface CodexTextRef {
  modelId: string;
  executionFingerprint: string;
  effort?: string;
}

// 项目、预设与节点都沿用 provider/model。~ 不在原生模型或档位字符集中。
// 绑定公开的执行器摘要，避免换账号或替换程序后自动用新身份发送旧项目。
const PREFIX = CODEX_EXTERNAL_PROVIDER_ID + '/';
const MODEL = /^[a-zA-Z0-9_.:-]{1,128}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;

export function isCodexTextRef(value?: string | null): boolean {
  return typeof value === 'string' && (value === CODEX_EXTERNAL_PROVIDER_ID || value.startsWith(PREFIX));
}

export function makeCodexTextRef(modelId: string, executionFingerprint: string, effort?: string): string {
  if (!MODEL.test(modelId) || !FINGERPRINT.test(executionFingerprint) || (effort !== undefined && !isCodexEffort(effort))) {
    throw new Error('请刷新 Codex 连接并重新选择模型');
  }
  return PREFIX + [modelId, effort ?? '', executionFingerprint].join('~');
}

export function parseCodexTextRef(value?: string | null): CodexTextRef | null {
  if (!value || !isCodexTextRef(value)) return null;
  const parts = value.slice(PREFIX.length).split('~');
  const [modelId, effort, executionFingerprint] = parts;
  if (parts.length !== 3 || !MODEL.test(modelId) || !FINGERPRINT.test(executionFingerprint)
    || (effort && !isCodexEffort(effort))) return null;
  return { modelId, executionFingerprint, ...(effort ? { effort } : {}) };
}

function option(model: ExternalAgentModel, value: string): ModelOption {
  return {
    value, label: model.name, provider: CODEX_EXTERNAL_PROVIDER_ID, badgeText: 'CX',
    nodeTypes: ['ai-text', 'ai-markdown', 'source-text', 'ai-shotlist'], inputModalities: ['text'],
  };
}

export function codexTextOption(provider: ExternalAgentDescriptor | undefined, ref: string): ModelOption | undefined {
  const selection = parseCodexTextRef(ref);
  if (!provider?.available || !selection || provider.executionFingerprint !== selection.executionFingerprint
    || !supportsCodexModel(provider.models, selection.modelId, selection.effort)) return;
  const model = provider.models.find((item) => item.id === selection.modelId);
  return model && option(model, ref);
}

export function codexTextGroup(provider?: ExternalAgentDescriptor, previous?: string): ModelGroup {
  const group: ModelGroup = { id: CODEX_EXTERNAL_PROVIDER_ID, name: 'Codex', badgeText: 'CX', description: '', models: [] };
  const fingerprint = provider?.executionFingerprint;
  if (!provider?.available || !fingerprint || !FINGERPRINT.test(fingerprint)) return group;
  const source = parseCodexTextRef(previous);
  const previousEffort = source?.executionFingerprint === fingerprint ? source.effort : undefined;
  group.models = provider.models.filter(({ id }) => MODEL.test(id)).map((model) => {
    const effort = previousEffort && model.reasoningEfforts?.includes(previousEffort)
      ? previousEffort : model.defaultReasoningEffort;
    return option(model, makeCodexTextRef(model.id, fingerprint, effort));
  });
  return group;
}
