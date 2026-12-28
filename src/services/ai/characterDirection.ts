import type { AppConfig } from '../../types';
import type { ImageCapability } from './mediaModelCapabilities';
import { resolveProviderCatalogId } from './providerPolicies';

const ALPHA = 'Background: true transparent PNG (RGBA, alpha 0 outside the character). No checkerboard, color fill, backdrop, shadow or glow. Keep clothing colors intact.';
// 与旧项目中保存的内置预设逐字相同，只替换背景句，保留衣服颜色、镜头和图片引用。
const CHROMA = 'Background: solid pure chroma green #00B140, completely flat and unlit, no gradient, no shadow, no vignette; keep this exact color out of the character itself.';

export function characterDirectionTemplate(action: 'walk' | 'run'): string {
  return `generate five variants in the blank grid spaces. The arrows represent the character's facing direction.
constraint: ${action === 'walk' ? '角色行走动作' : '角色奔跑动作，迈开双腿，一前一后'}
Layout: {
   "Row 1": ["Reference image, keep unchanged", "Right side view, facing right"],
   "Row 2 (Flat view)": ["Absolute front view", "Back view"],
   "Row 3 (Isometric 45° view)": ["Facing bottom-right, face visible", "Facing top-left, face not visible"]
   }
   All character features (appearance, accessories, weapons, pose, etc.) must remain consistent; only the orientation should change. Delete arrows after generation. ${ALPHA} The image should contain no text. \n{{ 文章内容 }}`;
}

type DirectionModel = {
  model: string;
  provider: string;
  config: Pick<AppConfig, 'providers' | 'generalModels'>;
  capability?: ImageCapability;
  workflowId?: string;
  imageBackground?: string;
};

// 仅此连接的精确型号实测能直接出透明原片。不给同名网关添加未声明的请求字段。
function supportsAlphaPrompt({ model, provider, config }: DirectionModel): boolean {
  const general = provider === 'general'
    ? config.generalModels?.find((item) => item.id === model.replace(/^general\//, ''))
    : undefined;
  const connection = general?.providerConfigId ?? provider;
  const modelId = general?.modelId ?? (model.startsWith(`${connection}/`) ? model.slice(connection.length + 1) : model);
  return modelId === 'gpt-image-2.6' && resolveProviderCatalogId(connection, config.providers[connection]) === 'cccapi';
}

/** 只用于本次八向提交。模型参数与生图节点读取同一份生效能力，不写回节点。 */
export function resolveCharacterDirection(input: DirectionModel) {
  const { capability, imageBackground, workflowId } = input;
  const backgrounds = capability?.backgrounds;
  const selected = capability?.backgroundIsFixed
    ? capability.defaultBackground
    : backgrounds?.find((value) => value.toLowerCase() === 'transparent');
  const transparent = selected?.toLowerCase() === 'transparent';
  const requireAlpha = !workflowId && (transparent || (!backgrounds?.length && supportsAlphaPrompt(input)));
  const previous = imageBackground === '' ? '' : backgrounds?.find((value) => value.toLowerCase() === imageBackground?.toLowerCase());
  return {
    requireAlpha,
    imageBackground: requireAlpha || capability?.backgroundIsFixed ? selected : previous,
    applyPrompt(prompt: string) {
      if (!requireAlpha) return prompt.replaceAll(ALPHA, CHROMA);
      const adapted = prompt.replaceAll(CHROMA, ALPHA);
      return adapted.includes(ALPHA) ? adapted : `${adapted}\n${ALPHA}`;
    },
  };
}
