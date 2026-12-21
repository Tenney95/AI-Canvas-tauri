/**
 * cccProviderGroups — 维护 CCC 分组目录与模型筛选。
 */
import type { ApiProviderConfig, ProviderModelSelection } from '../../types';
import { CCC_VIDEO_MODEL_IDS } from './providers/cccVideoModelManifest';

/** CCC 控制台公开的分组名称；权限与模型目录始终以该分组的 Key 返回值为准。 */
export const CCC_PROVIDER_GROUPS = [
  { name: '🍌香蕉（官k）', description: '香蕉官方 Key 分组', family: 'gemini-image' },
  { name: 'gpt-image-2/2.5（官k）', description: '官方图片参数与透明背景', family: 'gpt-image-2' },
  { name: 'CCC生图白嫖', description: '该渠道无法限制分辨率，请以渠道实际输出为准', family: 'gpt-image' },
  { name: 'CCC生图稳定', description: '自营 Adobe 图片渠道，支持 4K 传参', family: 'gpt-image' },
  { name: '视频', description: 'Seedance、MiniMax-H3 与 HappyWan 视频生成', family: 'video' },
  { name: '国模-稳定2折', description: 'DeepSeek、GLM、Qwen、Hy3、MiMo 等国产模型', family: 'domestic' },
  { name: 'GPT-Pro分组', description: 'GPT Pro 质量与稳定性分组', family: 'gpt-text' },
  { name: 'GPT-特价Pro', description: 'GPT Pro 特价分组', family: 'gpt-text' },
  { name: 'CC-MAX满血', description: 'Claude 稳定分组', family: 'claude' },
] as const;

/** 当前模型广场的香蕉候选；旧 ID 仅保留执行及已有配置兼容。 */
export const CCC_BANANA_MODEL_IDS = ['Nano-Banana-pro', 'Nano-Banana-2', 'Nano-Banana-2.1', 'Nano-Banana-3'] as const;

export function isCccBananaModelId(modelId: string): boolean {
  return CCC_BANANA_MODEL_IDS.some((id) => id === modelId);
}

export function isCccBananaGroup(group?: string): boolean {
  return CCC_PROVIDER_GROUPS.some((item) => item.name === group?.trim() && item.family === 'gemini-image');
}

const DOMESTIC_MODEL_IDS = new Set(['DeepSeek-V4.1-Flash', 'GLM-5.3-Flash', 'Qwen3.8-Flash', 'Hy3', 'mI MiMo-V2.5']);

/** 按控制台说明限定模型族；未收录分组与旧连接保留 Key 返回的目录。 */
export function filterCccGroupModels(models: readonly ProviderModelSelection[], group?: string): ProviderModelSelection[] {
  const definition = CCC_PROVIDER_GROUPS.find((item) => item.name === group?.trim());
  return models.filter((model) => {
    switch (definition?.family) {
      case 'gemini-image': return model.category === 'image' && /^(?:gemini-.*image|nano-banana)/i.test(model.id);
      case 'gpt-image-2': return model.category === 'image' && /^gpt-image-2(?:\.5)?(?:-|$)/i.test(model.id);
      case 'gpt-image': return model.category === 'image' && /^gpt-image-/i.test(model.id);
      case 'video': return model.category === 'video' && CCC_VIDEO_MODEL_IDS.some((id) => id === model.id);
      case 'domestic': return model.category === 'text' && DOMESTIC_MODEL_IDS.has(model.id);
      case 'gpt-text':
        if (model.category === 'image') return definition.name === 'GPT-Pro分组' && ['gpt-image-2', 'gpt-image-2.6'].includes(model.id);
        return model.category === 'text' && /^(?:gpt-|o\d|codex-)/i.test(model.id);
      case 'claude': return model.category === 'text' && /^claude-/i.test(model.id);
      default: return true;
    }
  });
}

/** 预置目录只用于已知分组的选择预览，不表示 Key 已验证或拥有全部型号权限。 */
export function getCccGroupPresetModels(models: readonly ProviderModelSelection[], group?: string): ProviderModelSelection[] {
  if (!CCC_PROVIDER_GROUPS.some((item) => item.name === group?.trim())) return [];
  if (isCccBananaGroup(group)) {
    return CCC_BANANA_MODEL_IDS.flatMap((id) => models.filter((model) => model.category === 'image' && model.id === id));
  }
  return filterCccGroupModels(models, group);
}

export function cccConnectionName(config?: Pick<ApiProviderConfig, 'cccGroup'>): string {
  return config?.cccGroup?.trim() ? `CCC API · ${config.cccGroup.trim()}` : 'CCC API';
}
