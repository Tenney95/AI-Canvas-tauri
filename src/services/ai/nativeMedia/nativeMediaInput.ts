/** 原生媒体回执的输入材料，只在内存中用于比对和计算摘要。 */
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../../types';
import { getMediaGenerationCategory } from '../../../utils/nodeGeneration';
import type { AppState } from '../../../store/useAppStore';
import { generationInputSnapshot } from '../../chat/canvasNodeVersion';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { sha256BytesHex } from '../../mediaDataUrl';
import { referencedInput as referencedVideoInput, videoInputData, videoInputFingerprintMaterial } from '../../videoBatchPlanning';
import { findDramaAsset, listGlobalDramaAssets } from '../../dramaAssetPrompt';
import { referencedScripts, scriptImageDependencyMaterial, scriptImageNodeId } from '../scriptImageReferences';
import { parseDramaMentionId } from '../../../types/dramaAssets';
import { formatShotVideoPrompt, parseShotlistRowMentionId } from '../../../types/shotlist';
import { hasControlCharacters } from '../../../utils/controlCharacters';

type MediaInputState = Pick<AppState, 'projects' | 'currentProjectId' | 'config' | 'customStyles'>
  & Partial<Pick<AppState, 'nodes' | 'edges' | 'workflows' | 'dramaAssets' | 'globalCharacters' | 'globalScenes' | 'globalProps'>>;
type FingerprintScheme = NativeMediaTaskRecord['fingerprintScheme'];

type CanvasInputState = MediaInputState & Parameters<typeof videoInputFingerprintMaterial>[1];

function mentionText(data: BaseNodeData) {
  return JSON.stringify([data.prompt, data.workflowInputs, data.videoReferences, data.comfyRefmods]);
}

/** 收集需要从持久画布恢复的 ID，指纹的字段、顺序和旧回执格式仍由原计算函数决定。 */
export function nativeMediaInputNodeIds(node: Node<BaseNodeData>, state: CanvasInputState, scheme: FingerprintScheme) {
  const ids = new Set<string>();
  if (scheme === 'media-input-v2') return ids;
  const encoder = new TextEncoder();
  const add = (id?: string) => {
    // 提示词可以包含任意字面文本，只有合法的持久节点 ID 才能参与查询。
    if (id && id.length <= 256 && !ids.has(id) && !hasControlCharacters(id) && encoder.encode(id).length <= 256) ids.add(id);
  };
  const drama = (id: string) => {
    if (!state.dramaAssets) return;
    const { assetId, referenceImageId, mergeAll } = parseDramaMentionId(id);
    const asset = findDramaAsset(state.dramaAssets, assetId, listGlobalDramaAssets(state));
    if (!asset) return;
    if (!asset.id.startsWith('global/')) {
      const selected = referenceImageId !== undefined ? asset.referenceImages?.find(row => row.id === referenceImageId)
        : asset.referenceImages?.find(row => row.id === asset.primaryReferenceImageId) ?? asset.referenceImages?.[0];
      add(selected?.sourceNodeId || (referenceImageId === undefined ? asset.imageNodeId : undefined));
    }
    if (mergeAll) for (const image of asset.referenceImages ?? []) add(image.sourceNodeId);
  };

  const visited = new Set<string>();
  const scan = (text: string, depth = 0) => {
    for (const [, id] of text.matchAll(/@\{([^}:]+)(?::[^}]*)?\}/g)) {
      add(id);
      add(scriptImageNodeId(id));
      const shot = parseShotlistRowMentionId(id);
      if (!shot || depth >= 8 || visited.has(id)) continue;
      visited.add(id);
      add(shot.nodeId);
      const sheet = state.nodes.find(item => item.id === shot.nodeId && item.data.type === 'ai-shotlist');
      const row = sheet?.data.shotlistRows?.find(item => item.id === shot.rowId);
      if (row) {
        if (row.frame?.kind === 'image') add(row.frame.nodeId);
        scan(formatShotVideoPrompt(row, sheet?.data.shotlistCinematography, node.data.cameraSettings), depth + 1);
      }
    }
    for (const [, id] of text.matchAll(/@drama\{([^:}]+):[^}]*\}/g)) drama(id);
  };
  scan(mentionText(node.data));
  if (scheme !== 'media-input-v3') {
    const input = referencedVideoInput(videoInputData(node, state), state, node.id);
    scan(input.text);
    for (const id of input.ids) add(scriptImageNodeId(id));
  }
  if (getMediaGenerationCategory(node.data.type) !== 'audio') {
    for (const script of referencedScripts(node.data.prompt || '', state.nodes)) {
      for (const mention of script.mentions) {
        if (mention.literal) continue;
        if (mention.reference?.kind === 'drama') drama(mention.reference.id);
        // 在补读前节点可能尚不在集合中，按原 token 找到候选，交现有脚本解析器判定类型。
        const id = /^@\{([^:}]+):/.exec(mention.token)?.[1];
        if (id) add(scriptImageNodeId(id));
      }
    }
  }
  return ids;
}

export function nativeMediaInputMaterial(node: Node<BaseNodeData>, state: MediaInputState,
  scheme: 'media-input-v2' | 'media-input-v3' = 'media-input-v2', dramaAssets = state.dramaAssets): string {
  const settings = state.projects.find((project) => project.id === state.currentProjectId)?.settings;
  const kind = getMediaGenerationCategory(node.data.type) ?? 'video';
  const modelRef = (node.data.model || settings?.defaultModels?.[kind])?.replace(/^general\//, '');
  const model = state.config.generalModels?.find((entry) => entry.id === modelRef);
  const original = ['media-input-v2', node.type, generationInputSnapshot(node.data, settings), model, state.customStyles];
  if (scheme === 'media-input-v2') return JSON.stringify(original);
  const edges = (state.edges ?? []).filter((edge) => edge.target === node.id);
  const referenced = new Set(edges.map((edge) => edge.source));
  const text = mentionText(node.data);
  for (const match of text.matchAll(/@\{([^}:]+)(?::[^}]*)?\}/g)) referenced.add(match[1]);
  const sources = [...referenced].sort().map((id) => {
    const source = state.nodes?.find((item) => item.id === id);
    return source ? [id, source.type, generationInputSnapshot(source.data, settings),
      source.data.imageUrl, source.data.videoUrl, source.data.audioUrl, source.data.output,
      source.data.relativePath, source.data.filePath, source.data.assetId,
      'storageRootRef' in source.data ? source.data.storageRootRef : undefined] : [id, null];
  });
  if (node.data.type === `source-${kind}`) {
    // 原始节点的素材在等待期间也可能被替换。文件以持久路径为准，重开后展示 URL 可以改变。
    const data = node.data;
    sources.push([node.id, data.storageRootRef, data.assetId, data.relativePath || data[`${kind}Url`] || data.filePath || data.output]);
  }
  const providerId = model?.providerConfigId ?? node.data.provider ?? (node.data.model || settings?.defaultModels?.[kind])?.split('/')[0];
  const provider = providerId ? state.config.providers[providerId] : undefined;
  const workflow = state.workflows?.find((item) => item.id === node.data.workflowId);
  const scriptImages = kind === 'audio' ? [] : scriptImageDependencyMaterial(
    node.data.prompt || '', state.nodes ?? [], dramaAssets, listGlobalDramaAssets(state),
  );
  return JSON.stringify(['media-input-v3', original, edges.map((edge) => [edge.id, edge.source, edge.sourceHandle, edge.targetHandle]), sources,
    workflow, provider && { baseUrl: provider.baseUrl, selectedModels: provider.selectedModels }, dramaAssets,
    ...(scriptImages.length ? [scriptImages] : [])]);
}

export function nativeCanvasMediaInputMaterial(node: Node<BaseNodeData>,
  state: CanvasInputState, scheme: FingerprintScheme): string {
  if (scheme !== 'media-input-v2' && scheme !== 'media-input-v3') return videoInputFingerprintMaterial(node, state);
  const library = state.dramaAssets;
  // 打开短剧资产页会更新浏览时间，画布任务只关心里面的素材有没有变。
  const assets = scheme === 'media-input-v3' && library?.lastViewedAt !== undefined
    ? { ...library, lastViewedAt: undefined } : library;
  return nativeMediaInputMaterial(node, state, scheme, assets);
}

export async function matchesNativeCanvasMediaInputFingerprint(node: Node<BaseNodeData>, state: MediaInputState,
  scheme: FingerprintScheme, material: string, expectedDigest: string): Promise<boolean> {
  const encoder = new TextEncoder();
  if (await sha256BytesHex(encoder.encode(material)) === expectedDigest) return true;
  // 老 v3 回执连浏览时间一起算，只有原来的完整摘要仍然对得上才能回填。
  if (scheme !== 'media-input-v3' || state.dramaAssets?.lastViewedAt === undefined) return false;
  return await sha256BytesHex(encoder.encode(nativeMediaInputMaterial(node, state, scheme))) === expectedDigest;
}
