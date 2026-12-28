/** 方舟画布生图按独立请求预估。单次请求的输入图计费规则由价格目录决定。 */
import { useAppStore } from '../../store/useAppStore';
import type { BaseNodeData } from '../../types';
import { imageJobCount } from '../ai/imageBatchSafety';
import { resolvePromptWithImageRefs } from '../ai/promptResolver';
import { getEnabledProjectStyleReferenceUrl, resolveProjectGenerationPrompt } from '../projectSettingsService';
import { applyGenerationCameraPrompt } from '../shotlistPromptService';
import { quoteVolcengineImage, usesVolcengineImageInputPricing, type PriceQuote } from './volcenginePricing';

async function countImageInputs(data: BaseNodeData, signal: AbortSignal): Promise<number> {
  const { nodes, projects, currentProjectId, customStyles } = useAppStore.getState();
  const settings = projects.find(({ id }) => id === currentProjectId)?.settings;
  const prompt = applyGenerationCameraPrompt(resolveProjectGenerationPrompt({
    prompt: data.prompt ?? '', data, settings, customStyles,
  }), nodes, data.cameraSettings);
  const urls = [getEnabledProjectStyleReferenceUrl(settings), data.outpaintInput?.url];
  if (/@(?:asset|drama|image)?\{/.test(prompt)) {
    const { imageUrls } = await resolvePromptWithImageRefs(prompt, {
      preferLocalImages: true, metadataOnly: true, includeScriptImages: true, cameraSettings: data.cameraSettings, signal,
    });
    urls.push(...imageUrls);
  }
  return new Set(urls.map((url) => url?.trim()).filter(Boolean)).size;
}

export async function estimateVolcengineImageJobs(
  data: BaseNodeData, dimensions: { width: number; height: number } | undefined, signal: AbortSignal,
): Promise<PriceQuote> {
  signal.throwIfAborted();
  const modelId = data.model ?? '';
  const inputImageCount = dimensions && usesVolcengineImageInputPricing(modelId)
    ? await countImageInputs(data, signal) : 0;
  signal.throwIfAborted();
  // 每个批次槽位各提交一次，首张免费和额外输入图的费用也按次计算。
  const quote = quoteVolcengineImage({ modelId, inputImageCount, outputCount: 1, ...dimensions });
  if (quote.amountMicros === null) return quote;
  return { ...quote, amountMicros: quote.amountMicros * imageJobCount(data) };
}
