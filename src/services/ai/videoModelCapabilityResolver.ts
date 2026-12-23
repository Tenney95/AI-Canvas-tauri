/** 插件与批量规划共用的模型能力入口；未知模型不按名称猜测能力。 */
import type { AppConfig } from '../../types';
import type { ModelExecutionProfile, NumericInputConstraint, VideoModelCapability, VideoParameterCapabilityOverride } from '../../types/aiTypes';
import { getApimartSeedanceCapability, type ApimartSeedanceCapability } from './apimartVideoModels';
import { getVolcengineSeedanceCapability } from './volcengineVideoModels';
import { getDreaminaVideoCapability } from './dreaminaModels';
import { MUSE_VIDEO_CAPABILITY, MUSE_VIDEO_MODEL } from './museModels';
import { getGrsaiVideoCapability } from './grsaiModels';
import { getModelProtocolPresetVideoCapability } from './modelProtocolPresets';
import { SORA2U_MODEL_MANIFEST, withSora2uReferenceLimits } from './providers/sora2uModelManifest';
import { resolveProviderCatalogId } from './providerPolicies';
import { resolveRelayonVideoCapability } from './providers/relayonModelManifest';
import { resolveNextRouterVideoCapability } from './providers/nextRouterVideoManifest';
import { CCC_VIDEO_MODEL_MANIFEST, usesCccMetasoV2Model, usesCccVideoProtocol } from './providers/cccVideoModelManifest';
import { resolveKlingModelContract, resolveTianheVideoCapability } from './providerCatalogService';
import { resolveEffectivePromptLimits } from './imagePromptLimits';
import { sandVideoCapability, SAND_VIDEO_MODEL_ID, sandSite } from './providers/sandVideoContract';
import { magiGatewayCapability, magiVideoGateway } from './providers/magiVideoGateways';

function withVerifiedVideoLimits(verified: VideoModelCapability, configured: VideoModelCapability | undefined): VideoModelCapability {
  if (!configured || !verified.durations?.length) return verified;
  const allowed = verified.durations.filter((seconds) =>
    (configured.minDuration === undefined || seconds >= configured.minDuration)
    && (configured.maxDuration === undefined || seconds <= configured.maxDuration)
    && (!configured.durations?.length || configured.durations.includes(seconds)));
  // 旧声明完全偏离原合同，恢复已核实的档位与默认值，显式请求仍按有效档位校验。
  const durations = allowed.length > 0 ? allowed : verified.durations;
  const preferred = configured.defaultDuration ?? verified.defaultDuration;
  return {
    ...verified,
    ...resolveEffectivePromptLimits(verified, configured),
    durations,
    minDuration: durations[0],
    maxDuration: durations.at(-1),
    defaultDuration: preferred !== undefined && durations.includes(preferred) ? preferred
      : verified.defaultDuration !== undefined && durations.includes(verified.defaultDuration) ? verified.defaultDuration : durations[0],
  };
}

/** 参数面板、预检和生成共用有效合同；只做运行期投影，不改写已保存的连接。 */
export function resolveConfiguredVideoCapability(
  catalogId: string | undefined,
  modelId: string,
  profile?: ModelExecutionProfile,
  capability?: VideoModelCapability,
): VideoModelCapability | undefined {
  const configured = capability ?? getModelProtocolPresetVideoCapability(profile);
  // Saved CCC video connections may still declare zero references from the text-only release.
  if (catalogId === 'cccapi' && usesCccMetasoV2Model(modelId) && usesCccVideoProtocol(modelId, profile)) {
    const verified = CCC_VIDEO_MODEL_MANIFEST.find(({ id }) => id === modelId)?.videoCapability;
    if (verified) return withVerifiedVideoLimits(verified, configured);
  }
  const sand = sandSite(catalogId);
  if (sand && modelId === SAND_VIDEO_MODEL_ID) return withVerifiedVideoLimits(sandVideoCapability(sand.variant), configured);
  const gateway = magiVideoGateway(catalogId);
  const verifiedGateway = gateway && magiGatewayCapability(gateway, modelId);
  if (verifiedGateway) return withVerifiedVideoLimits(verifiedGateway, configured);
  if (catalogId === 'relayonapi') return resolveRelayonVideoCapability(modelId, profile, configured);
  if (catalogId === 'next-router') return resolveNextRouterVideoCapability(modelId, profile, configured);
  if (catalogId === 'tianhe') return resolveTianheVideoCapability(modelId, profile, configured);
  if (catalogId === 'kling') {
    const verified = resolveKlingModelContract(modelId, profile)?.videoCapability;
    if (verified) return withVerifiedVideoLimits(verified, configured);
  }
  return catalogId === 'sora2u' ? withSora2uReferenceLimits(modelId, configured) : configured;
}

function safeRange(range: NumericInputConstraint | undefined): NumericInputConstraint | undefined {
  return range === undefined ? undefined : {
    min: range.min, max: range.max, minExclusive: range.minExclusive, maxExclusive: range.maxExclusive,
  };
}

function safeOverride(override: VideoParameterCapabilityOverride | undefined): VideoParameterCapabilityOverride | undefined {
  return override === undefined ? undefined : {
    resolutions: override.resolutions ? [...override.resolutions] : undefined,
    ratios: override.ratios ? [...override.ratios] : undefined,
    ratiosByResolution: override.ratiosByResolution ? Object.fromEntries(
      Object.entries(override.ratiosByResolution).map(([resolution, ratios]) => [resolution, [...ratios]]),
    ) : undefined,
    defaultRatio: override.defaultRatio, requiresRatio: override.requiresRatio, ratioFromFirstFrame: override.ratioFromFirstFrame,
    automaticDurationOnly: override.automaticDurationOnly,
  };
}

/** 白名单投影，防止旧配置或导入记录的未知字段混入插件可见摘要。 */
function safeCapability(capability: VideoModelCapability): VideoModelCapability {
  const constraints = capability.inputConstraints;
  return {
    operations: capability.operations ? [...capability.operations] : undefined,
    promptMaxCharacters: capability.promptMaxCharacters,
    promptMaxNonAsciiCharacters: capability.promptMaxNonAsciiCharacters,
    requiresReference: capability.requiresReference,
    resolutions: capability.resolutions ? [...capability.resolutions] : undefined,
    defaultResolution: capability.defaultResolution,
    ratios: capability.ratios ? [...capability.ratios] : undefined,
    defaultRatio: capability.defaultRatio,
    inputModeCapabilities: capability.inputModeCapabilities ? {
      ...(capability.inputModeCapabilities.text ? { text: safeOverride(capability.inputModeCapabilities.text) } : {}),
      ...(capability.inputModeCapabilities.keyframe ? { keyframe: safeOverride(capability.inputModeCapabilities.keyframe) } : {}),
      ...(capability.inputModeCapabilities.reference ? { reference: safeOverride(capability.inputModeCapabilities.reference) } : {}),
      ...(capability.inputModeCapabilities.mixed ? { mixed: safeOverride(capability.inputModeCapabilities.mixed) } : {}),
    } : undefined,
    operationCapabilities: capability.operationCapabilities ? {
      ...(capability.operationCapabilities['text-to-video'] ? { 'text-to-video': safeOverride(capability.operationCapabilities['text-to-video']) } : {}),
      ...(capability.operationCapabilities['image-to-video'] ? { 'image-to-video': safeOverride(capability.operationCapabilities['image-to-video']) } : {}),
      ...(capability.operationCapabilities['video-to-video'] ? { 'video-to-video': safeOverride(capability.operationCapabilities['video-to-video']) } : {}),
    } : undefined,
    frameRates: capability.frameRates ? [...capability.frameRates] : undefined,
    defaultFrameRate: capability.defaultFrameRate,
    durations: capability.durations ? [...capability.durations] : undefined,
    minDuration: capability.minDuration, maxDuration: capability.maxDuration,
    defaultDuration: capability.defaultDuration, automaticDurationValue: capability.automaticDurationValue,
    supportsAudio: capability.supportsAudio, supportsStandaloneAudio: capability.supportsStandaloneAudio,
    supportsKeyframes: capability.supportsKeyframes,
    allowFrameAndReferenceMix: capability.allowFrameAndReferenceMix,
    maxImageReferences: capability.maxImageReferences, maxVideoReferences: capability.maxVideoReferences,
    maxAudioReferences: capability.maxAudioReferences,
    maxVideoAudioReferences: capability.maxVideoAudioReferences,
    inputConstraints: constraints ? {
      promptMinCharacters: constraints.promptMinCharacters, maxBase64DecodedBytes: constraints.maxBase64DecodedBytes,
      referenceVideo: constraints.referenceVideo ? {
        width: safeRange(constraints.referenceVideo.width),
        durationSeconds: safeRange(constraints.referenceVideo.durationSeconds),
        totalDurationSeconds: safeRange(constraints.referenceVideo.totalDurationSeconds),
      } : undefined,
      referenceAudio: constraints.referenceAudio ? {
        durationSeconds: safeRange(constraints.referenceAudio.durationSeconds),
        totalDurationSeconds: safeRange(constraints.referenceAudio.totalDurationSeconds),
      } : undefined,
    } : undefined,
  };
}

function fromNativeCapability(capability: ApimartSeedanceCapability): VideoModelCapability {
  return {
    operations: [...capability.operations],
    resolutions: [...capability.resolutions],
    defaultResolution: capability.defaultResolution,
    ratios: [...capability.ratios],
    defaultRatio: capability.defaultRatio,
    ...(capability.durations ? { durations: [...capability.durations] } : {}),
    minDuration: capability.minDuration,
    maxDuration: capability.maxDuration,
    defaultDuration: capability.defaultDuration,
    automaticDurationValue: capability.automaticDurationValue,
    supportsAudio: Boolean(capability.audioField),
    supportsStandaloneAudio: capability.allowsAudioOnly,
    maxImageReferences: capability.maxImageReferences,
    maxVideoReferences: capability.maxVideoReferences,
    maxAudioReferences: capability.maxAudioReferences,
    ...(capability.imageWithRoles ? { allowFrameAndReferenceMix: false } : {}),
    inputConstraints: capability.inputConstraints,
    inputModeCapabilities: capability.inputModeCapabilities,
    operationCapabilities: capability.operationCapabilities,
  };
}

/** 只返回参数能力，不输出连接地址、协议模板或凭据。 */
export function resolveVideoModelCapability(
  modelId: string,
  config: AppConfig,
  resolution?: string,
): VideoModelCapability | undefined {
  if (modelId.startsWith('comfyui/')) return undefined;
  if (modelId.startsWith('general/')) {
    const general = config.generalModels?.find((model) => model.id === modelId.slice('general/'.length));
    if (!general || general.category !== 'video') return undefined;
    const catalogId = resolveProviderCatalogId(general.providerConfigId, config.providers[general.providerConfigId]);
    const capability = resolveConfiguredVideoCapability(catalogId, general.modelId, general.executionProfile, general.videoCapability);
    return capability ? safeCapability(capability) : undefined;
  }

  const separator = modelId.indexOf('/');
  if (separator <= 0) return undefined;
  const provider = modelId.slice(0, separator);
  const rawId = modelId.slice(separator + 1);
  const catalogId = resolveProviderCatalogId(provider, config.providers[provider]);
  let capability: VideoModelCapability | undefined;
  if (provider === 'apimart' || provider === 'volcengine') {
    const native = provider === 'apimart'
      ? getApimartSeedanceCapability(rawId)
      : getVolcengineSeedanceCapability(rawId);
    capability = native ? fromNativeCapability(native) : undefined;
  } else if (provider === 'dreamina') {
    const native = getDreaminaVideoCapability(rawId);
    if (native) {
      capability = {
        operations: [...native.operations], resolutions: [...native.resolutions],
        defaultResolution: native.defaultResolution, ratios: [...native.ratios],
        defaultRatio: native.defaultRatio, minDuration: native.minDuration,
        maxDuration: native.maxDuration, defaultDuration: native.defaultDuration,
        supportsAudio: Boolean(native.audioField), supportsStandaloneAudio: native.allowsAudioOnly,
        maxImageReferences: native.maxImageReferences, maxVideoReferences: native.maxVideoReferences,
        maxAudioReferences: native.maxAudioReferences,
      };
    }
  } else if (provider === 'muse' && rawId === MUSE_VIDEO_MODEL) {
    capability = MUSE_VIDEO_CAPABILITY;
  } else if (provider === 'grsai') {
    capability = getGrsaiVideoCapability(rawId, resolution);
  }
  if (!capability) {
    const selected = config.providers[provider]?.selectedModels?.find((model) => (
      model.category === 'video' && (model.id === rawId || model.id === modelId)
    ));
    const configured = selected?.videoCapability ?? getModelProtocolPresetVideoCapability(selected?.executionProfile)
      ?? (catalogId === 'sora2u'
        ? SORA2U_MODEL_MANIFEST.find((model) => model.category === 'video' && model.id === rawId)?.videoCapability : undefined);
    capability = resolveConfiguredVideoCapability(catalogId, rawId, selected?.executionProfile, configured);
  }
  if (catalogId === 'sora2u') capability = withSora2uReferenceLimits(rawId, capability);
  return capability ? safeCapability(capability) : undefined;
}
