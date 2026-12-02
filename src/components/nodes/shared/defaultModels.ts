/** 兼容旧的模型目录入口，新调用直接使用模型服务。 */
export {
  defaultModelGroups,
  isProviderCategoryVisible,
  getConfiguredModelGroups,
  getGeneralModelGroups,
  getMediaModelOptions,
  findMediaModelOption,
  type MediaModelKind,
  type MediaModelOption,
} from '../../../services/ai/modelCatalog';
export {
  DEFAULT_TEXT_CONTEXT_WINDOW,
  isVisionCapableTextModel,
  hasVisionInputCapability,
  resolveTextModelContextSpec,
  type TextModelContextSpec,
} from '../../../services/ai/textModelCapabilities';
