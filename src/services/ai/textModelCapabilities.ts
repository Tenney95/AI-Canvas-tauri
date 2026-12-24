import type { GeneralModelConfig } from '../../types';
import { isCodexTextRef } from './codexTextModel';

export interface TextModelContextSpec {
  /** 模型上下文窗口（token，估算口径） */
  contextWindow: number;
  /** 建议为输出保留的 token 预算 */
  outputBudget: number;
  /** declared=用户声明；catalog=按模型 ID 匹配目录；default=保守默认值 */
  source: 'declared' | 'catalog' | 'default';
}

/** 按模型 ID 关键字推断上下文窗口；顺序敏感，先匹配的优先。 */
const TEXT_MODEL_CONTEXT_CATALOG: Array<[RegExp, number]> = [
  [/gpt-5/i, 400_000],
  [/gpt-4o|gpt-4/i, 128_000],
  [/\bo[34]\b|o[34]-mini/i, 200_000],
  [/claude/i, 200_000],
  [/gemini/i, 1_000_000],
  [/deepseek/i, 128_000],
  [/kimi|moonshot/i, 256_000],
  [/glm/i, 128_000],
  [/minimax/i, 1_000_000],
  [/qwen/i, 131_072],
  [/llama/i, 128_000],
];

/** 未识别模型的保守默认窗口。 */
export const DEFAULT_TEXT_CONTEXT_WINDOW = 32_000;

/** 已知能读图的文本模型 ID 关键字；顺序无关。 */
const VISION_TEXT_MODEL_PATTERNS: RegExp[] = [
  /gpt-5|gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision/i,
  /(?:^|\/)gpt-6(?:\.\d+)?-(?:astra|sol|terra|luna)(?:$|-)/i,
  /\bo[34]\b/i,
  /claude/i,
  /gemini/i,
  /grok-[2-9]|grok.*vision/i,
  /qwen.*(vl|omni)/i,
  /glm-4[.-]?\d*v|glm-4v/i,
  /internvl|llava|minicpm-v|pixtral|molmo|idefics/i,
  /step-1o|step-1v/i,
  /doubao.*(vision|seed)/i,
  /kimi.*(vl|latest)|moonshot-v1-\d+k-vision/i,
  // DeepSeek Flash 已支持视觉；不把中转／自托管的旧 V4 Flash 或 Pro 当作新版。
  /(?:^|\/)deepseek-(?:flash|v4\.1-flash(?:-1017)?|v4-flash-vision-exp)$/i,
];

/**
 * 缺少显式能力时，按已知模型 ID 兼容判断图片输入；未命中时不自动认定支持视觉。
 * 调用方有模态声明时应使用 hasVisionInputCapability，保留用户与渠道的明确限制。
 */
export function isVisionCapableTextModel(modelId: string): boolean {
  return !isCodexTextRef(modelId) && VISION_TEXT_MODEL_PATTERNS.some((pattern) => pattern.test(modelId));
}

/** 显式能力优先；旧模型缺少声明时保留受限的 ID 目录兼容判断。 */
export function hasVisionInputCapability(model: {
  modelId: string;
  inputModalities?: Array<'text' | 'image'>;
}): boolean {
  return model.inputModalities !== undefined
    ? model.inputModalities.includes('image')
    : isVisionCapableTextModel(model.modelId);
}

function suggestedOutputBudget(contextWindow: number): number {
  return Math.min(8_192, Math.max(1_024, Math.floor(contextWindow / 8)));
}

/**
 * 解析文本模型的上下文规格。
 * 用户在模型配置中声明的 contextWindow 优先；否则按模型 ID 匹配目录；
 * 都没有时使用保守默认值。所有结果均为估算口径。
 */
export function resolveTextModelContextSpec(
  model?: Pick<GeneralModelConfig, 'modelId' | 'contextWindow' | 'catalogMaxOutputTokens'> | null,
): TextModelContextSpec {
  const declared = model?.contextWindow && model.contextWindow > 0 ? model.contextWindow : undefined;
  const matched = !declared && model
    ? TEXT_MODEL_CONTEXT_CATALOG.find(([pattern]) => pattern.test(model.modelId))?.[1]
    : undefined;
  const contextWindow = declared ?? matched ?? DEFAULT_TEXT_CONTEXT_WINDOW;
  const outputLimit = model?.catalogMaxOutputTokens;
  const outputBudget = Math.min(suggestedOutputBudget(contextWindow), Math.max(0, contextWindow - 1),
    outputLimit !== undefined && Number.isSafeInteger(outputLimit) && outputLimit > 0 ? outputLimit : Infinity);
  return {
    contextWindow,
    outputBudget,
    source: declared ? 'declared' : matched ? 'catalog' : 'default',
  };
}
