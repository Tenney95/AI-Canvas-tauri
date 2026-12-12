/** 恢复时重取原连接的当前配置；直连声明式模型不冒充通用模型目录中的另一个 ID。 */
import { useAppStore } from '../../../store/useAppStore';
import type { GeneralModelConfig } from '../../../types';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { resolveGeneralModelConnection } from '../helpers';
import { getProviderDefinition, resolveCccGeminiImageExecutionProfile } from '../providerCatalogService';
import { resolveProviderCatalogId } from '../providerPolicies';
import { resolveMinimaxExecutionProfile } from '../providers/minimaxModelManifest';
import { relayLayerMode, relayLayerModel } from '../imageLayerModels';

export function resolveNativeProtocolConnection(record: NativeMediaTaskRecord) {
  const layer = record.recovery?.kind === 'general-protocol' ? relayLayerMode(record.recovery.modelId) : undefined;
  if (layer && (record.category !== 'image' || record.modelRef !== `${record.providerConfigId}/${layer.id}`)) return undefined;
  if (record.modelRef?.startsWith('general/')) {
    const general = resolveGeneralModelConnection(record.modelRef, { forRecovery: true });
    if (!general || general.providerConfigId !== record.providerConfigId) return undefined;
    if (record.category !== 'video' || general.model.category !== 'video' || general.model.executionProfile
      || resolveProviderCatalogId(general.providerConfigId, general.provider) !== 'minimax') return general;
    // 与提交使用同一缺省合同；调用方仍须核对原回执的协议摘要才能查询。
    const executionProfile = resolveMinimaxExecutionProfile(general.model.modelId);
    return executionProfile ? { ...general, model: { ...general.model, executionProfile } } : general;
  }
  if (record.recovery?.kind !== 'general-protocol' || !record.recovery.modelId) return undefined;
  const provider = useAppStore.getState().config.providers[record.providerConfigId];
  if (!provider) return undefined;
  const modelId = record.recovery.modelId;
  const definition = getProviderDefinition(record.providerConfigId, provider);
  if (layer && definition?.id !== layer.channel) return undefined;
  const selected = provider.selectedModels?.find((model) => model.id === modelId && model.category === record.category);
  const catalog = definition?.models?.find((model) => model.id === modelId && model.category === record.category);
  const profile = record.category === 'image' && definition?.id === 'cccapi'
    ? resolveCccGeminiImageExecutionProfile(modelId, selected?.executionProfile ?? catalog?.executionProfile)
    : layer ? relayLayerModel(layer).executionProfile : selected?.executionProfile ?? catalog?.executionProfile;
  if (!profile) return undefined;
  const model: GeneralModelConfig = { id: modelId, modelId, name: selected?.name ?? catalog?.name ?? modelId,
    category: record.category, providerConfigId: record.providerConfigId, executionProfile: profile };
  return { model, provider, providerConfigId: record.providerConfigId,
    baseUrl: provider.baseUrl?.trim() || definition?.defaultBaseUrl || '', apiKey: provider.apiKey || '' };
}
