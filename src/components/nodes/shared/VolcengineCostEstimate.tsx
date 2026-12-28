/**
 * 生成栏费用提示，复用火山方舟的收据入口样式。
 */
import { Icon } from '@iconify/react';
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { shallow } from 'zustand/vanilla/shallow';
import type { BaseNodeData } from '../../../types';
import { useT } from '../../../i18n';
import { useAppStore } from '../../../store/useAppStore';
import { getCanvasNodeById } from '../../../utils/canvasRenderProjection';
import { resolveGenerationNodeData } from '../../../utils/nodeGeneration';
import { DEFAULT_VIDEO_FPS, mapImageDimensions } from '../../../services/aiDimensions';
import { normalizeSeedreamSize } from '../../../services/ai/helpers';
import { getImageCapability } from '../../../services/ai/mediaModelCapabilities';
import { METASO_EXTERNAL_URL, METASO_H3_VIDEO } from '../../../services/ai/providers/metasoModelManifest';
import { getVolcengineSeedanceCapability, isVolcengineSeedance25Model } from '../../../services/ai/volcengineVideoModels';
import { estimateMetasoSeedanceMicros, fetchMetasoH3YuanPerCredit, fetchMetasoVideoCredits, getMetasoSeedanceRates,
  METASO_QUOTE_TTL_MS, resolveMetasoQuoteMedia, resolveMetasoVideoPricingModel } from '../../../services/billing/metasoSeedancePricing';
import { quoteVolcengineImage, quoteVolcengineVideo, formatCny, usesVolcengineImageInputPricing,
  type PriceQuote } from '../../../services/billing/volcenginePricing';
import { estimateVolcengineImageJobs } from '../../../services/billing/volcengineImageEstimate';
import { openExternal } from '../../settings/providerConnection/providerConnectionShared';

function CostEstimateAction({ label, title, accessibleLabel, onClick }: {
  label: string; title: string; accessibleLabel: string; onClick: () => void;
}) {
  return <button
    type="button"
    className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 text-xs text-canvas-text-secondary hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-canvas-text"
    title={title}
    aria-label={accessibleLabel}
    onClick={onClick}
  >
    <Icon icon="lucide:receipt-text" width="14" />
    <span>{label}</span>
  </button>;
}

function MetasoCostEstimate({ data, modelRef }: { data: BaseNodeData; modelRef: string }) {
  const t = useT();
  const model = useAppStore((state) => resolveMetasoVideoPricingModel(modelRef, state.config));
  const view = useAppStore(useShallow((state) => model ? {
    nodeId: state.activeNodeId, projectId: state.currentProjectId, revision: state.getCurrentRevision(),
    settings: state.projects.find(({ id }) => id === state.currentProjectId)?.settings, customStyles: state.customStyles,
  } : undefined));
  const sourceMedia = useAppStore(useShallow((state) => {
    if (!model || !state.activeNodeId) return [];
    const connected = state.edges.filter(({ target }) => target === state.activeNodeId).map(({ source }) => source);
    const manual = (data.videoReferences ?? []).map(({ sourceNodeId }) => sourceNodeId);
    const mentioned = [...(data.prompt ?? '').matchAll(/@\{([^:{}]+):/g)].map((match) => match[1].split(/\/(?:shot|cell)\//)[0]);
    return [...new Set([...connected, ...manual, ...mentioned])].flatMap((id) => {
      const source = id ? getCanvasNodeById(state.nodes, id)?.data : undefined;
      return source ? [id, source.imageUrl, source.videoUrl, source.audioUrl, source.sourceUrl, source.filePath] : [];
    });
  }));
  const duration = data.seedanceDuration ?? (data.videoFrames === undefined
    ? model?.videoCapability?.defaultDuration ?? 4 : (data.videoFrames - 1) / (data.videoFps ?? DEFAULT_VIDEO_FPS));
  const requestedResolution = (data.seedanceResolution || model?.videoCapability?.defaultResolution || '720p').trim().toLowerCase();
  const resolution = model?.videoCapability?.resolutions?.find((value) => value.toLowerCase() === requestedResolution);
  const h3 = model?.id === METASO_H3_VIDEO;
  const maxDuration = h3 && resolution === '2K' ? 15 : model?.videoCapability?.maxDuration ?? 15;
  const rates = model && resolution ? getMetasoSeedanceRates(model.id, resolution) : undefined;
  const input = useMemo(() => view?.nodeId && model && resolution && (h3 || rates)
    && Number.isInteger(duration) && duration >= 4 && duration <= maxDuration
    ? { data, nodeId: view.nodeId, modelId: model.id, resolution, duration, sourceMedia } : null,
  [view, model, h3, rates, data, resolution, duration, maxDuration, sourceMedia]);
  const [result, setResult] = useState<{
    input: NonNullable<typeof input>; videoSeconds: number | null; credits: number | null; h3ReferenceMicros: number | null;
  }>();

  useEffect(() => {
    if (!input) return;
    const quoteInput = input;
    const { data, nodeId, modelId, resolution, duration } = quoteInput;
    const controller = new AbortController();
    const { signal } = controller;
    let timer = window.setTimeout(() => void refresh(), 350);

    async function refresh() {
      try {
        const media = await resolveMetasoQuoteMedia(nodeId, data, duration, modelId, signal);
        if (signal.aborted) return;
        setResult((previous) => previous?.input === quoteInput ? previous
          : { input: quoteInput, videoSeconds: media.inputVideoSeconds, credits: null, h3ReferenceMicros: null });
        const [credits, yuanPerCredit] = await Promise.all([
          fetchMetasoVideoCredits(modelId, resolution, duration, media, signal).catch(() => null),
          modelId === METASO_H3_VIDEO && media.inputVideoSeconds !== null
            ? fetchMetasoH3YuanPerCredit(signal).catch(() => null) : null,
        ]);
        const converted = credits !== null && yuanPerCredit !== null ? Math.round(credits * yuanPerCredit * 1_000_000) : null;
        const h3ReferenceMicros = Number.isSafeInteger(converted) ? converted : null;
        if (!signal.aborted) setResult({ input: quoteInput, videoSeconds: media.inputVideoSeconds, credits, h3ReferenceMicros });
      } catch {
        if (!signal.aborted) setResult({ input: quoteInput, videoSeconds: null, credits: null, h3ReferenceMicros: null });
      } finally {
        if (!signal.aborted) timer = window.setTimeout(() => void refresh(), METASO_QUOTE_TTL_MS);
      }
    }

    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [input]);

  if (!model) return null;
  const current = result?.input === input ? result : undefined;
  const amount = h3 ? current?.h3ReferenceMicros ?? null
    : rates ? estimateMetasoSeedanceMicros(rates, duration, current?.videoSeconds ?? null) : null;
  const reference = amount === null ? '' : t(h3 ? '参考 {amount}' : '低至 {amount}', { amount: formatCny(amount) });
  const credits = current?.credits === null || current?.credits === undefined ? ''
    : t('预计 {credits} 积分', { credits: Number(current.credits.toFixed(2)) });
  const label = [credits, reference].filter(Boolean).join(' · ') || t('待估价');
  const title = h3
    ? t('按秘塔 H3 标准通道估算。人民币按官网零售积分套餐折算，账户启用 Context IR 时另计。')
    : rates ? t('秘塔官网参考价：有参考视频时按参考时长加生成时长计，低至 {withVideo} 元/秒。无参考视频时按生成时长计，低至 {withoutVideo} 元/秒。最终扣费以秘塔为准。',
      { withVideo: (rates.withVideo / 100).toFixed(2), withoutVideo: (rates.withoutVideo / 100).toFixed(2) })
    : t('秘塔暂无当前分辨率的参考价');

  return <CostEstimateAction label={label} title={title} accessibleLabel={t('{label}，查看秘塔官网定价', { label })}
    onClick={() => void openExternal(METASO_EXTERNAL_URL)} />;
}

function VolcengineEstimateAction({ label, explanation, onOpenRecords }: {
  label: string; explanation: string; onOpenRecords: () => void;
}) {
  return <CostEstimateAction
    label={label}
    title={`${explanation} 点击查看火山方舟用量记录；最终扣费以方舟账单为准。`}
    accessibleLabel={`${label}，查看火山方舟用量记录`}
    onClick={onOpenRecords}
  />;
}

function ReferenceImageEstimate({ data, width, height, onOpenRecords }: {
  data: BaseNodeData; width: number; height: number; onOpenRecords: () => void;
}) {
  const view = useAppStore(useShallow((state) => {
    const nodeId = state.activeNodeId;
    const projectId = state.currentProjectId;
    if (!nodeId || !projectId) return null;
    const active = getCanvasNodeById(state.nodes, nodeId);
    if (!active || !shallow(resolveGenerationNodeData(active.data), data)) return null;
    return {
      nodeId, projectId, revision: state.getCurrentRevision(), epoch: state.projectExecutionContext?.runtimeEpoch,
      settings: state.projects.find(({ id }) => id === projectId)?.settings, customStyles: state.customStyles,
      nodes: state.nodes, dramaAssets: state.dramaAssets,
    };
  }));
  // 即便参数改回原值，也只显示本次节点和引用快照的估价。
  const input = useMemo(() => view && { data, width, height }, [data, width, height, view]);
  const [result, setResult] = useState<{ input: NonNullable<typeof input>; quote: PriceQuote }>();
  useEffect(() => {
    if (!input) return;
    const controller = new AbortController();
    const { signal } = controller;
    void estimateVolcengineImageJobs(input.data, { width: input.width, height: input.height }, signal)
      .then((quote) => { if (!signal.aborted) setResult({ input, quote }); })
      .catch(() => { /* 引用暂不可用时保留待估价，不能把缺失的输入视作免费。 */ });
    return () => controller.abort();
  }, [input]);

  const quote = result?.input === input ? result.quote : undefined;
  const label = quote?.amountMicros == null ? '待估价' : `预计 ${formatCny(quote.amountMicros)}`;
  return <VolcengineEstimateAction label={label} explanation={quote?.reason ?? '待估价'} onOpenRecords={onOpenRecords} />;
}

export default function NodeCostEstimate({ data, onOpenRecords }: { data: BaseNodeData; onOpenRecords: () => void }) {
  if (data.workflowId || !data.model) return null;
  if (data.provider === 'general' && data.type === 'ai-video') return <MetasoCostEstimate data={data} modelRef={data.model} />;
  if (data.provider !== 'volcengine' || !['ai-image', 'ai-video'].includes(data.type)) return null;
  const video = data.type === 'ai-video';
  const size = String(data.imageSize || '2K');
  const ratio = String(data.aspectRatio || '1:1');
  const modelId = data.model.replace(/^volcengine\//, '');
  const normalizedSize = normalizeSeedreamSize(modelId, size);
  const preset = getImageCapability(modelId)?.dimensionPresets?.[normalizedSize]?.[ratio];
  const dimensions = ['自适应', 'auto', 'adaptive'].includes(ratio) ? undefined
    : preset ? { width: preset[0], height: preset[1] } : mapImageDimensions(normalizedSize, ratio);
  if (!video && dimensions && usesVolcengineImageInputPricing(modelId)) {
    return <ReferenceImageEstimate data={data} {...dimensions} onOpenRecords={onOpenRecords} />;
  }
  const hasInputVideo = data.videoReferences?.some((item) => item.mediaKind === 'video') || false;
  const hasFrameReference = data.videoReferences?.some((item) => item.role === 'first_frame' || item.role === 'last_frame') || false;
  const videoCapability = getVolcengineSeedanceCapability(modelId);
  const seedance25 = isVolcengineSeedance25Model(modelId);
  const videoDuration = seedance25 && hasInputVideo ? videoCapability?.automaticDurationValue ?? -1
    : data.seedanceDuration ?? videoCapability?.defaultDuration ?? videoCapability?.automaticDurationValue ?? 5;
  const videoRatio = seedance25 && (hasInputVideo || hasFrameReference) ? 'adaptive'
    : String(data.seedanceRatio || videoCapability?.defaultRatio || '16:9').replace(/^auto$/, 'adaptive');
  const videoResolution = String(data.seedanceResolution || videoCapability?.defaultResolution || '720p');
  const quote = video ? quoteVolcengineVideo({
    modelId: data.model,
    durationSeconds: videoDuration,
    resolution: videoResolution,
    ratio: videoRatio,
    fps: data.videoFps,
    inputVideoSeconds: hasInputVideo ? 1 : undefined,
  }) : quoteVolcengineImage({
    modelId: data.model, inputImageCount: 0,
    outputCount: Number(data.batchCount) || 1,
    width: dimensions?.width, height: dimensions?.height,
  });
  const example = video && quote.amountMicros === null && !hasInputVideo
    && (videoDuration < 0 || videoRatio === 'adaptive')
    ? quoteVolcengineVideo({ modelId: data.model, durationSeconds: videoDuration < 0 ? 5 : videoDuration,
      resolution: videoResolution, ratio: videoRatio === 'adaptive' ? '16:9' : videoRatio, fps: data.videoFps })
    : null;
  const hasExample = example?.amountMicros !== null && example?.amountMicros !== undefined;

  const amount = hasExample ? formatCny(example.amountMicros) : formatCny(quote.amountMicros);
  const label = hasExample ? `示例 ${amount}` : quote.amountMicros === null ? '待估价' : `预计 ${amount}`;
  const explanation = hasExample
    ? `按${videoDuration < 0 ? '5 秒' : `${videoDuration} 秒`}${videoRatio === 'adaptive' ? '、16:9 画幅' : ''}作示例；实际费用可能不同。`
    : quote.reason;

  return <VolcengineEstimateAction label={label} explanation={explanation} onOpenRecords={onOpenRecords} />;
}
