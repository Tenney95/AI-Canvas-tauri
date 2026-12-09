import type { BaseNodeData } from '../../types';
import { getGenerationNodeType } from '../../utils/nodeGeneration';
import { filterMarkdownInlineRanges } from '../../utils/renderMarkdown';
import { parseDramaMentionId, type DramaAsset, type DramaAssetLibrary } from '../../types/dramaAssets';
import { collectCharacterReferenceUrls, findDramaAsset, resolveDramaActionMediaRef, resolveDramaAssetImageRef } from '../dramaAssetPrompt';
import { getFileCategory } from '../fs/core';
import { parseProjectAssetMention } from '../../utils/projectAssetMention';

type ScriptNode = { id: string; data: BaseNodeData };

export type ScriptImageReference = {
  kind: 'node' | 'drama' | 'asset' | 'chat';
  id: string;
  label: string;
};

interface ScriptMention {
  start: number;
  end: number;
  token: string;
  label: string;
  reference?: ScriptImageReference;
  literal?: true;
}

export interface ReferencedScript {
  start: number;
  end: number;
  body: string;
  mentions: ScriptMention[];
  hasGeneratedSupplement: boolean;
}

const NODE_MENTION = /@\{([^:{}\r\n]+):([^{}\r\n]+)\}/g;
const BODY_MENTION = /@(asset|drama|image|skill|model|refmod|wf)?\{([^{}\r\n]+)\}/g;
const LOCAL_ASSET_PATH = /^(?:[A-Za-z]:[\\/]|\/(?!\/))/;
const TRAVERSAL = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const GENERATED_SUPPLEMENT = /\r?\n\r?\n## 待补参考图(?:\r?\n> 全局短剧素材库暂时无法读取。)?(?:\r?\n- (?:角色|场景|道具)「[^\r\n]+」[^\r\n]+)+\s*$/u;
const IMAGE_NODES = new Set(['ai-image', 'source-image', 'ai-storyboard', 'ai-director', 'ai-panorama', 'ai-animation']);

export function scriptImageNodeId(id: string): string {
  return /^(.*)\/cell\/\d+$/.exec(id)?.[1] ?? id;
}

function readBodyMention(match: RegExpMatchArray, nodes: ReadonlyMap<string, ScriptNode>): ScriptMention {
  const [token, kind, raw] = match;
  const start = match.index ?? 0;
  const entry: ScriptMention = { token, start, end: start + token.length, label: token };
  if (kind === 'asset') {
    const parsed = parseProjectAssetMention(raw, { encoded: true });
    if (parsed.kind === 'project') {
      const label = parsed.fileName || '素材';
      const image = getFileCategory(label) === 'image';
      return { ...entry, label, reference: image ? { kind: 'asset' as const, id: parsed.value, label } : undefined };
    }
    if (parsed.kind === 'missing') {
      return { ...entry, label: `${parsed.fileName}（需重新选择）`, reference: undefined };
    }
    if (parsed.kind !== 'local') {
      return entry;
    }
    const label = parsed.fileName || '素材';
    const image = getFileCategory(label) === 'image';
    const reference = image && LOCAL_ASSET_PATH.test(parsed.path) && !TRAVERSAL.test(parsed.path)
      ? { kind: 'asset' as const, id: parsed.path, label } : undefined;
    return { ...entry, label, reference };
  }
  if (kind === 'image' || kind === 'model' || kind === 'skill') {
    const [id, name] = raw.split('|', 2);
    const label = name || id;
    const reference = kind === 'image' && /^chat-ref-[a-f0-9-]{36}\.(png|jpg|webp)$/.test(id)
      ? { kind: 'chat' as const, id, label } : undefined;
    return { ...entry, label, reference };
  }
  if (kind && kind !== 'drama') return entry;
  const separator = raw.indexOf(':');
  if (separator < 1) return entry;
  const id = raw.slice(0, separator);
  const label = raw.slice(separator + 1);
  if (kind === 'drama') {
    return { ...entry, label, reference: parseDramaMentionId(id).voiceClipId === undefined ? { kind: 'drama', id, label } : undefined };
  }
  const node = nodes.get(scriptImageNodeId(id));
  const isCell = scriptImageNodeId(id) !== id;
  const isImage = isCell || (node && IMAGE_NODES.has(node.data.type));
  return { ...entry, label: node || isCell ? label : `${label}（引用已失效，请重新 @）`,
    reference: isImage ? { kind: 'node', id, label } : undefined };
}

export function hasScriptImageReference(prompt: string, nodes: readonly ScriptNode[], globalOnly = false): boolean {
  return referencedScripts(prompt, nodes).some(({ mentions }) => mentions.some(({ reference }) =>
    reference && (!globalOnly || (reference.kind === 'drama' && reference.id.startsWith('global/')))));
}
/** 仅扫描当次输入直接选中的文档，替换结果不会再作为文档引用扫描。 */
export function referencedScripts(prompt: string, nodes: readonly ScriptNode[]): ReferencedScript[] {
  if (!prompt.includes('@{')) return [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const scripts: ReferencedScript[] = [];
  for (const match of prompt.matchAll(NODE_MENTION)) {
    const node = byId.get(match[1]);
    const output = node?.data.output;
    if (getGenerationNodeType(node?.data.type) !== 'ai-text' || !output?.trim()) continue;
    const body = output.replace(GENERATED_SUPPLEMENT, '');
    const mentions = [...body.matchAll(BODY_MENTION)].map((item) => readBodyMention(item, byId));
    const eligible = new Set(filterMarkdownInlineRanges(body, mentions));
    const start = match.index ?? 0;
    scripts.push({
      start, end: start + match[0].length, body,
      hasGeneratedSupplement: body !== output,
      mentions: mentions.map((item) => eligible.has(item) ? item : { ...item, reference: undefined, literal: true }),
    });
  }
  return scripts;
}

/** 仅记录脚本直接引用的图片，不让第二层文档使一次媒体任务失效。 */
export function scriptImageDependencyMaterial(
  prompt: string, nodes: ScriptNode[], library?: DramaAssetLibrary, globalAssets: DramaAsset[] = [],
): unknown[] {
  const references = new Map<string, ScriptImageReference>();
  for (const script of referencedScripts(prompt, nodes)) {
    for (const { reference } of script.mentions) {
      if (reference) references.set(`${reference.kind}:${reference.id}`, reference);
    }
  }
  const nodeMaterial = (id: string | undefined) => {
    const data = id ? nodes.find((node) => node.id === id)?.data : undefined;
    return data ? [data.imageUrl, data.thumbnailUrl, data.sourceUrl, data.mediaVersion, data.filePath, data.assetId,
      data.mattingMask, data.annotation, data.annotationLayer, data.directorCaptureUrls] : undefined;
  };
  return [...references.values()].flatMap((reference): unknown[] => {
    if (reference.kind === 'node') {
      const baseId = scriptImageNodeId(reference.id);
      const cell = /\/cell\/(\d+)$/.exec(reference.id);
      const data = cell ? nodes.find((node) => node.id === baseId)?.data : undefined;
      return [[reference.kind, reference.id, nodeMaterial(baseId), data && [
        data.storyboardRows, data.storyboardCols, data.storyboardRowPositions, data.storyboardColPositions,
        data.storyboardOverrides?.[Number(cell?.[1])],
      ]]];
    }
    if (reference.kind !== 'drama' || !library) return [[reference.kind, reference.id]];
    const { assetId, referenceImageId, actionId, actionMediaId, mergeAll } = parseDramaMentionId(reference.id);
    const asset = findDramaAsset(library, assetId, globalAssets);
    if (actionId !== undefined) {
      const action = resolveDramaActionMediaRef(asset, actionId, actionMediaId);
      return action?.kind === 'video' ? [] : [[reference.kind, reference.id, action]];
    }
    const image = asset ? resolveDramaAssetImageRef(asset, nodes, referenceImageId) : undefined;
    const imageNodeIds = mergeAll ? asset?.referenceImages?.map((entry) => entry.sourceNodeId) : undefined;
    return [[reference.kind, reference.id, image, nodeMaterial(image?.imageNodeId),
      asset && mergeAll ? collectCharacterReferenceUrls(asset, nodes) : undefined, imageNodeIds?.map(nodeMaterial)]];
  });
}
