/** 对同一份配置解析助手文本模型，供请求、预算及本地选择提示使用。 */
import type { AppConfig, ChatApiProtocol, ProjectSettings } from '../../types';
import type { ModelExecutionProfile, ModelExecutionProtocol } from '../../types/aiTypes';
import { CODEX_EXTERNAL_PROVIDER_ID } from '../../types/externalAgent';
import { DEFAULT_BASE_URLS } from '../../constants/api';
import { getAssistantTextModelCandidates } from '../projectSettingsService';
import { resolveChatApiProtocol, resolveNativeTextChatProtocol } from './chatApiProtocol';
import { isCodexTextRef, parseCodexTextRef } from './codexTextModel';
import { extractModelName, resolveGeneralModelConnection } from './helpers';
import { getConfiguredModelGroups, selectedTextInputModalities } from './modelCatalog';
import { getModelProtocolPreset, resolveModelExecutionProfile } from './modelProtocol';
import { MUSE_BASE_URL, MUSE_TEXT_MODEL } from './museModels';
import { hasVisionInputCapability, isVisionCapableTextModel, resolveTextModelContextSpec } from './textModelCapabilities';

export interface ResolvedModelConfig {
  selectionId: string;
  providerConfigId: string;
  baseUrl: string;
  apiKey: string;
  modelName: string;
  protocol: ModelExecutionProtocol;
  chatApiProtocol: ChatApiProtocol;
  usesChatApiProtocol: boolean;
  supportsVision: boolean;
  /** 网页问答没有原生 function calling；省略时沿用既有模型工具能力。 */
  supportsTools?: boolean;
  transport?: 'muse-webview' | 'codex';
  pluginProfile?: ModelExecutionProfile;
  budget?: ReturnType<typeof resolveTextModelContextSpec>;
  catalogOutputDeclared?: boolean;
  contextSpec?: ReturnType<typeof resolveTextModelContextSpec>;
  connectionBaseUrl?: string;
  connectionCatalogId?: string;
}

/** 只对默认选择应用回退，显式指定的型号及 Codex 身份不能改投另一条连接。 */
export function resolveConfiguredAssistantModel(
  config: AppConfig, settings?: ProjectSettings, modelId?: string,
): ResolvedModelConfig | null {
  const candidates = modelId !== undefined ? [modelId] : getAssistantTextModelCandidates(settings, config.assistantModelId);
  return resolveCandidates(config, candidates);
}

/** 仅返回型号标识。没有可用替代时保留原选择，供用户检查和修复。 */
export function getEffectiveAssistantModelId(config: AppConfig, settings?: ProjectSettings): string | undefined {
  const candidates = getAssistantTextModelCandidates(settings, config.assistantModelId);
  if (candidates.length < 2) return candidates[0];
  return resolveCandidates(config, candidates)?.selectionId ?? candidates[0];
}

function resolveCandidates(config: AppConfig, candidates: string[]): ResolvedModelConfig | null {
  for (const candidate of candidates) {
    const resolved = resolveAssistantModelById(config, candidate);
    if (resolved || isCodexTextRef(candidate)) return resolved;
  }
  return null;
}

function resolveAssistantModelById(config: AppConfig, assistantModelId: string): ResolvedModelConfig | null {
  if (isCodexTextRef(assistantModelId)) {
    const selection = parseCodexTextRef(assistantModelId);
    if (!selection) return null;
    // 只描述文字能力。执行器在实际发送前复核本机目录和身份，不解析厂商连接。
    return {
      selectionId: assistantModelId, providerConfigId: CODEX_EXTERNAL_PROVIDER_ID, modelName: selection.modelId,
      transport: 'codex', supportsVision: false, supportsTools: false, baseUrl: '', apiKey: '',
      protocol: getModelProtocolPreset('openai-chat'), chatApiProtocol: 'openai-compatible', usesChatApiProtocol: false,
      contextSpec: resolveTextModelContextSpec({ modelId: selection.modelId }),
    };
  }

  const generalModelId = assistantModelId.replace(/^general\//, '');
  const gm = config.generalModels?.find(
    (model) => model.id === generalModelId && model.category === 'text',
  );

  if (gm) {
    const connection = resolveGeneralModelConnection(assistantModelId, { config });
    if (!connection?.baseUrl || !gm.modelId) return null;
    const { provider, baseUrl } = connection;

    const nativeTextProtocol = resolveNativeTextChatProtocol(gm.executionProfile, provider.catalogId);
    let protocol: ModelExecutionProtocol;
    try {
      protocol = gm.executionProfile && gm.executionProfile.preset !== 'plugin' && !nativeTextProtocol
        ? resolveModelExecutionProfile(gm.executionProfile) ?? getModelProtocolPreset('openai-chat')
        : getModelProtocolPreset('openai-chat');
    } catch {
      return null;
    }

    return {
      selectionId: assistantModelId,
      providerConfigId: connection.providerConfigId,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      apiKey: provider.apiKey || '',
      modelName: gm.modelId,
      protocol,
      chatApiProtocol: nativeTextProtocol ?? resolveChatApiProtocol(provider.chatApiProtocol),
      usesChatApiProtocol: !gm.executionProfile || !!nativeTextProtocol || gm.executionProfile.preset === 'plugin',
      pluginProfile: gm.executionProfile?.preset === 'plugin' ? gm.executionProfile : undefined,
      supportsVision: hasVisionInputCapability(gm),
      contextSpec: resolveTextModelContextSpec(gm),
      connectionBaseUrl: provider.baseUrl, connectionCatalogId: provider.catalogId,
      ...(provider.catalogId === 'magpie' && gm.executionProfile?.preset !== 'plugin' ? {
        budget: resolveTextModelContextSpec(gm), catalogOutputDeclared: gm.catalogMaxOutputTokens !== undefined,
      } : {}),
    };
  }

  const builtInModel = getConfiguredModelGroups(config, 'ai-text')
    .flatMap((group) => group.models)
    .find((model) => model.value === assistantModelId);
  if (!builtInModel) return null;
  const provider = config.providers[builtInModel.provider];
  const contextSpec = resolveTextModelContextSpec({
    modelId: builtInModel.value, contextWindow: builtInModel.contextWindow,
  });
  if (builtInModel.provider === 'muse') {
    if (!provider || (provider.catalogId ?? 'muse') !== 'muse'
      || extractModelName(builtInModel.value, 'muse') !== MUSE_TEXT_MODEL) return null;
    return {
      selectionId: assistantModelId,
      providerConfigId: builtInModel.provider,
      baseUrl: MUSE_BASE_URL,
      apiKey: '',
      modelName: MUSE_TEXT_MODEL,
      protocol: getModelProtocolPreset('openai-chat'),
      chatApiProtocol: 'openai-compatible',
      usesChatApiProtocol: true,
      supportsVision: builtInModel.inputModalities?.includes('image') ?? true,
      supportsTools: false,
      transport: 'muse-webview',
      contextSpec,
      connectionBaseUrl: provider.baseUrl, connectionCatalogId: provider.catalogId,
    };
  }
  const baseUrl = provider?.baseUrl || DEFAULT_BASE_URLS[builtInModel.provider] || '';
  if (!provider?.apiKey || !baseUrl) return null;
  const modelName = extractModelName(builtInModel.value, builtInModel.provider);

  return {
    selectionId: assistantModelId,
    providerConfigId: builtInModel.provider,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey: provider.apiKey,
    modelName,
    protocol: getModelProtocolPreset('openai-chat'),
    chatApiProtocol: resolveChatApiProtocol(provider.chatApiProtocol),
    usesChatApiProtocol: true,
    contextSpec,
    connectionBaseUrl: provider.baseUrl, connectionCatalogId: provider.catalogId,
    supportsVision: selectedTextInputModalities(provider.selectedModels, builtInModel.provider, modelName)
      ?.includes('image') ?? isVisionCapableTextModel(assistantModelId),
  };
}
