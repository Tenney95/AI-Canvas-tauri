import type { Node } from '@xyflow/react';
import { t } from '../../../../../i18n';
import { isProviderCategoryVisible } from '../../../../../services/ai/modelCatalog';
import { resolveProviderCatalogId } from '../../../../../services/ai/providerPolicies';
import {
  GOOGLE_GEMINI_BASE_URL, GOOGLE_MODEL_MANIFEST, GOOGLE_NANO_BANANA_3_LAYER_MODE,
} from '../../../../../services/ai/providers/googleModelManifest';
import {
  completeCanvasDerivation, isCanvasDerivationFresh, isCanvasDerivationTargetCurrent, registerCanvasDerivation,
} from '../../../../../services/canvasDerivationGuard';
import { configValuesEqual } from '../../../../../services/configPatch';
import { fetchImageForCrop, getProjectDataDir, saveBinaryToProjectData, saveDataUrlToProjectData } from '../../../../../services/fileService';
import { getRelativeAssetPath } from '../../../../../services/fs/assetIndex';
import { trashPathKey } from '../../../../../services/fs/undoTrashJournal';
import { localMediaUrlToPath } from '../../../../../utils/mediaUrl';
import { executeGeneration } from '../../../../../services/generationService';
import { resolveProjectGenerationPrompt } from '../../../../../services/projectSettingsService';
import { derivedNodePlacement, generateId } from '../../../../../store/store.utils';
import { useAppStore, type AppState } from '../../../../../store/useAppStore';
import type { BaseNodeData } from '../../../../../types';
import { createPresetNode } from '../../toolbar/presetAction';
import { selectRegisteredImageLayers } from './registeredImageLayers';

const IMAGE_EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
};

function extensionForImageSource(source: string, mimeType: string): string {
  const byMime = IMAGE_EXTENSION_BY_MIME[mimeType.toLowerCase()];
  if (byMime) return byMime;
  const match = source.match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i);
  return match?.[1]?.toLowerCase() || 'png';
}

/** 抠图沿用原有落盘方式。提交分层时另存编辑器临时图，避免节点引用关闭后失效的 blob。 */
export async function saveComposerSourceToProject(source: string, projectId: string, assertCurrent?: () => void) {
  const stem = assertCurrent ? `composer_layer_${generateId()}` : `composer_subject_${Date.now()}`;
  const resolvedSource = await fetchImageForCrop(source);
  const options = assertCurrent ? { assertCurrent, throwOnError: true } : undefined;
  if (resolvedSource.startsWith('data:')) {
    const mime = resolvedSource.match(/^data:([^;,]+)/i)?.[1] ?? 'image/png';
    return saveDataUrlToProjectData(resolvedSource, projectId, `${stem}.${extensionForImageSource(source, mime)}`, options);
  }
  const response = await fetch(resolvedSource);
  if (!response.ok) throw new Error(t('图片读取失败：HTTP {status}', { status: response.status }));
  const blob = await response.blob();
  return saveBinaryToProjectData(
    new Uint8Array(await blob.arrayBuffer()), projectId, `${stem}.${extensionForImageSource(source, blob.type)}`, options,
  );
}

const layerModel = GOOGLE_MODEL_MANIFEST.find((model) => model.id === GOOGLE_NANO_BANANA_3_LAYER_MODE)!;
const googleOrigin = new URL(GOOGLE_GEMINI_BASE_URL).origin;

function enabledLayerModels(config: AppState['config']) {
  return (config.generalModels ?? []).filter((model) => {
    if (model.category !== 'image' || model.modelId !== layerModel.id) return false;
    const id = model.providerConfigId;
    const provider = config.providers[id];
    if (!provider?.apiKey?.trim() || resolveProviderCatalogId(id, provider) !== 'google'
      || !isProviderCategoryVisible(config, id, 'image')
      || provider.selectedModels && !provider.selectedModels.some((item) => item.id === model.modelId && item.category === 'image')
      || !configValuesEqual(model.executionProfile, layerModel.executionProfile)) return false;
    try {
      return new URL(provider.baseUrl?.trim() || GOOGLE_GEMINI_BASE_URL).origin === googleOrigin;
    } catch { return false; }
  });
}

export function getComposerLayerConnections(config: AppState['config']): { id: string; name: string }[] {
  return enabledLayerModels(config).map(({ providerConfigId: id }) => ({ id, name: config.providers[id].name || id }));
}

export interface ComposerLayerOptions {
  connectionId: string;
  imageSize: '1K' | '2K';
  instruction: string;
}

interface ComposerLayerRequest extends ComposerLayerOptions {
  nodeId: string;
  source: string;
  width: number;
  height: number;
  isCurrent: () => boolean;
}

function closestLayerRatio(width: number, height: number) {
  const distance = (ratio: string) => {
    const [w, h] = ratio.split(':').map(Number);
    return Math.abs(Math.log(width * h / (height * w)));
  };
  return layerModel.imageCapability!.ratios!.reduce((best, ratio) => distance(ratio) < distance(best) ? ratio : best);
}

function canReferenceImage(node: Node<BaseNodeData>) {
  const { data } = node;
  // 节点引用会合并标注和蒙版。只有引用解析后仍是所选原图，才能直接复用该节点。
  return (data.type === 'ai-image' || data.type === 'source-image')
    && !data.annotation && !data.annotationLayer && !data.mattingMask && !/[{}:\r\n]/.test(node.id);
}

function sameNodeImage(before: Node<BaseNodeData>, after: Node<BaseNodeData>, native: boolean) {
  if (before.id !== after.id || before.data.type !== after.data.type
    || before.data.mediaVersion !== after.data.mediaVersion) return false;
  const source = before.data.imageUrl || before.data.thumbnailUrl;
  const current = after.data.imageUrl || after.data.thumbnailUrl;
  if (source === current) return true;
  if (!native) return false;
  // 原生生成准备会将项目内的 file URL 还原为 Tauri 素材 URL。只接受同一本地文件。
  const previousPath = localMediaUrlToPath(source);
  const currentPath = localMediaUrlToPath(current);
  return !!previousPath && !!currentPath && trashPathKey(previousPath) === trashPathKey(currentPath);
}

/** 生成节点是回执的唯一落点。编辑器只读取已交付的整组结果，不持有任务或覆盖源图。 */
export async function generateComposerLayers(request: ComposerLayerRequest): Promise<string[]> {
  const { nodeId, source, width, height, imageSize, connectionId, isCurrent } = request;
  const store = useAppStore.getState();
  const anchor = store.nodes.find((item) => item.id === nodeId);
  const model = enabledLayerModels(store.config).find((item) => item.providerConfigId === connectionId);
  if (!model) throw new Error(t('请先启用 Google 官方分层编辑模型'));
  if (!source || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
    || !layerModel.imageCapability!.resolutions!.includes(imageSize)) {
    throw new Error(t('图片图层尺寸无效，请重新添加图片'));
  }
  if (!anchor || !isCurrent()) throw new Error(t('图片节点已失效，请重试'));
  let cancelled = false;
  const guard = registerCanvasDerivation(store, nodeId, { onCancel: () => { cancelled = true; } });
  if (!guard) throw new Error(t('图片节点已失效，请重试'));
  const native = store.projectExecutionContext?.modelGeneration === 1;
  const sameAnchor = (state: AppState) => state.nodes.some((item) => sameNodeImage(anchor, item, native));
  const assertCurrent = () => {
    const current = useAppStore.getState();
    if (!isCurrent() || !isCanvasDerivationFresh(guard, current) || !sameAnchor(current)
      || current.config.providers[connectionId] !== store.config.providers[connectionId]
      || !current.config.generalModels?.includes(model)) throw new Error(t('画布或生成输入已变化，请重新生成'));
  };
  try {
    const prompt = request.instruction.trim() || 'Separate the main subjects and the background into editable layers.';
    const settings = store.projects.find((project) => project.id === store.currentProjectId)?.settings;
    const name = t('AI 分层');
    const text = resolveProjectGenerationPrompt({ prompt, data: { type: 'ai-image', label: name }, settings,
      customStyles: store.customStyles });
    if (/@[\w-]*\{/.test(text)) throw new Error(t('分层描述不能包含其他素材引用'));

    // 原生生成会把内联图片和外部文件迁入项目。先派生稳定的输入，避免改写原节点。
    const path = native ? localMediaUrlToPath(source) : undefined;
    const root = path ? await getProjectDataDir(guard.projectId) : undefined;
    const needsCopy = /^blob:/i.test(source) || (native && /^data:/i.test(source))
      || (path && (!root || !getRelativeAssetPath(path, root)));
    const matchesImage = (item: Node<BaseNodeData>) => (item.data.imageUrl || item.data.thumbnailUrl) === source && canReferenceImage(item);
    const existing = needsCopy ? undefined : matchesImage(anchor) ? anchor : store.nodes.find(matchesImage);
    assertCurrent();
    let input: Node<BaseNodeData>;
    if (existing) {
      input = existing;
    } else {
      const saved = await saveComposerSourceToProject(source, guard.projectId, assertCurrent);
      if (!saved?.assetUrl) throw new Error(t('媒体保存失败，请检查保存目录和媒体来源'));
      input = {
        id: generateId(), type: 'source-image', ...derivedNodePlacement(anchor),
        data: { type: 'source-image', role: 'source', status: 'success', label: t('原图'),
          imageUrl: saved.assetUrl, thumbnailUrl: saved.assetUrl, filePath: saved.filePath,
          imageWidth: width, imageHeight: height, nodeWidth: 280, nodeHeight: Math.max(120, Math.round(280 * height / width)) },
      };
    }
    assertCurrent();
    const label = input.data.label?.replace(/[{}\r\n]/g, ' ').trim() || t('原图');
    const { node, edge } = createPresetNode({ ...input, data: { ...input.data, label } }, {
      label: name, icon: 'mdi:layers-triple-outline', filledPrompt: prompt, shouldTrigger: true,
      override: { provider: 'general', model: `general/${model.id}`, imageSize, aspectRatio: closestLayerRatio(width, height) },
    });
    node.data.batchCount = 1;
    store.addNodesWithEdges(existing ? [node] : [input, node], [edge]);
    const result = await executeGeneration(node.id);
    if (!result.success) throw new Error(result.message || t('AI 分层失败'));

    // 新节点和媒体回填会正常推进 revision。此时核对项目代际、来源和本次派生节点。
    const current = useAppStore.getState();
    if (cancelled || !isCurrent() || !isCanvasDerivationTargetCurrent(guard, current) || !sameAnchor(current)
      || !current.nodes.some((item) => sameNodeImage(input, item, native) && canReferenceImage(item))) {
      throw new Error(t('分层结果已保留在画布，当前图层已更改'));
    }
    const output = current.nodes.find((item) => item.id === node.id)?.data;
    const layers = output?.status === 'success' && output.imageLayer?.index === 0
      ? selectRegisteredImageLayers(output, current.nodes) : [];
    if (!layers.length || result.imageOutputCount !== undefined && layers.length !== result.imageOutputCount) {
      throw new Error(t('分层结果不完整，请在画布中查看原任务'));
    }
    return layers;
  } finally {
    completeCanvasDerivation(guard);
  }
}
