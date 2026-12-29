/**
 * settings/providerConnection/providerConnectionModels — 候选模型的合并与能力规范化。
 *
 * 合并规则的核心：用户手动改过的分类 / 描述 / 输入模态优先于目录或 Agent 带来的值，
 * 避免每次拉取模型清单都把人工修正冲掉。
 */
import type { ApiProviderConfig, ProviderModelSelection } from '../../../types';
import type { VideoModelCapability } from '../../../types/aiTypes';
import { assertModelCapabilityProtocol } from '../../../services/ai/modelCapabilityValidation';
import { assertVideoModelCapability } from '../../../services/ai/videoRequestResolver';

/** Fold the previous connection-level image default into selected models when editing it. */
export function materializeLegacyImageProtocolDefault(
  models: ProviderModelSelection[],
  config?: Pick<ApiProviderConfig, 'imageProtocolDefault' | 'imageReferenceRequestModeDefault'>,
): ProviderModelSelection[] {
  if (!config?.imageProtocolDefault && !config?.imageReferenceRequestModeDefault) return models;
  return models.map((model) => model.category === 'image'
    ? {
        ...model,
        executionProfile: model.executionProfile ?? config.imageProtocolDefault,
        imageReferenceRequestMode: model.imageReferenceRequestMode
          ?? config.imageReferenceRequestModeDefault,
      }
    : model);
}

export function mergeModels(
  current: ProviderModelSelection[],
  incoming: ProviderModelSelection[],
  options: { preferIncomingConfiguration?: boolean; preferIncomingManualMetadata?: boolean } = {},
): ProviderModelSelection[] {
  const models = new Map(current.map((model) => [model.id, model]));
  for (const model of incoming) {
    const existing = models.get(model.id);
    const incomingHasOnlyRawName = model.name.trim().toLowerCase() === model.id.trim().toLowerCase();
    const existingHasFriendlyName = existing
      && existing.name.trim().toLowerCase() !== existing.id.trim().toLowerCase();
    const preserveExistingMetadata = incomingHasOnlyRawName && existingHasFriendlyName;
    // 用户手动指定过分类时，重新拉取目录或合并模型不再覆盖该分类。
    const preserveExistingCategory = Boolean(existing?.categoryManual)
      || (options.preferIncomingConfiguration
        ? preserveExistingMetadata && !model.categoryManual && !model.executionProfile
        : Boolean(existing?.executionProfile) || preserveExistingMetadata);
    // 编辑初始化可显式让保存值覆盖本地新模板；目录刷新仍默认保留当前编辑值。
    const category = preserveExistingCategory && existing ? existing.category : model.category;
    const currentContract = existing?.category === category ? existing : undefined;
    const incomingContract = model.category === category ? model : undefined;
    const configuration = options.preferIncomingConfiguration ? incomingContract : currentContract;
    const fallbackConfiguration = options.preferIncomingConfiguration ? currentContract : incomingContract;
    // 显式协议及其能力成套保留。裸目录项只能提供元数据，不能把另一个操作的能力拼进当前协议。
    const fallback = configuration?.executionProfile ? undefined : fallbackConfiguration;
    // 编辑初始化时分别恢复已勾选项的手动值。刷新目录时仍以当前编辑为准。
    const keepDescription = existing?.descriptionManual
      && !(options.preferIncomingManualMetadata && model.descriptionManual);
    const keepModalities = existing?.inputModalitiesManual
      && !(options.preferIncomingManualMetadata && incomingContract?.inputModalitiesManual);
    models.set(model.id, {
      ...existing,
      ...model,
      name: preserveExistingMetadata ? existing.name : model.name,
      category,
      description: keepDescription
        ? existing.description
        : model.descriptionManual ? model.description : model.description || existing?.description,
      descriptionManual: existing?.descriptionManual || model.descriptionManual,
      inputModalities: keepModalities
        ? existing.inputModalities
        : incomingContract?.inputModalities ?? currentContract?.inputModalities,
      inputModalitiesManual: existing?.inputModalitiesManual || incomingContract?.inputModalitiesManual,
      categoryManual: existing?.categoryManual ?? model.categoryManual,
      imageCapability: category === 'image' ? configuration?.imageCapability ?? fallback?.imageCapability : undefined,
      videoCapability: category === 'video' ? configuration?.videoCapability ?? fallback?.videoCapability : undefined,
      executionProfile: configuration?.executionProfile ?? fallback?.executionProfile,
      imageReferenceRequestMode: category === 'image'
        ? configuration?.imageReferenceRequestMode ?? fallback?.imageReferenceRequestMode : undefined,
      catalogTextLimits: category === 'text' ? incomingContract?.catalogTextLimits
        ?? (incomingContract && Object.hasOwn(incomingContract, 'catalogTextLimits') ? undefined : currentContract?.catalogTextLimits)
        : undefined,
    });
  }
  return [...models.values()];
}

// 编辑器候选预设只用于展示，绝不能把未声明字段补进权威 capability。
export function createEditableVideoCapability(
  capability?: VideoModelCapability,
): VideoModelCapability {
  return {
    ...capability,
    ...(capability?.ratios ? { ratios: [...capability.ratios] } : {}),
    ...(capability?.resolutions ? { resolutions: [...capability.resolutions] } : {}),
    ...(capability?.frameRates ? { frameRates: [...capability.frameRates] } : {}),
    ...(capability?.durations ? { durations: [...capability.durations] } : {}),
    ...(capability?.inputModeCapabilities
      ? { inputModeCapabilities: structuredClone(capability.inputModeCapabilities) }
      : {}),
    ...(capability?.operationCapabilities
      ? { operationCapabilities: structuredClone(capability.operationCapabilities) }
      : {}),
    ...(capability?.inputConstraints
      ? { inputConstraints: structuredClone(capability.inputConstraints) }
      : {}),
  };
}

export function keepDeclaredVideoCapabilityDefault<T>(
  currentDefault: T | undefined,
  allowedValues: readonly T[],
): T | undefined {
  return currentDefault !== undefined && allowedValues.includes(currentDefault)
    ? currentDefault
    : undefined;
}

export function assertProviderModelsVideoCapabilities(
  models: readonly ProviderModelSelection[],
): void {
  for (const model of models) {
    try {
      if (model.category === 'video' && model.videoCapability) assertVideoModelCapability(model.videoCapability);
      assertModelCapabilityProtocol(model);
    } catch (error) {
      const detail = error instanceof Error ? error.message : '能力声明无效';
      throw new Error(`模型“${model.name}”的能力配置无效：${detail}`, { cause: error });
    }
  }
}
